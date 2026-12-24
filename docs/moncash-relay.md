# MonCash relay

Digicel only accepts MonCash Button API calls from whitelisted IPs (announced
Dec 2026, enforced "before Christmas"). Our three MonCash apps run on Vercel,
which has no fixed outbound IP. Vercel's Static IPs would cost $100 per project
per month.

So their server-side MonCash calls go through a small relay on the Oracle VM
that already serves `voice.edlight.org`. Digicel whitelists that one IP.

```
code.edlight.org ─┐
edlight.org ──────┼──► https://voice.edlight.org/moncash/{live|sandbox}/<path> ──► moncashbutton.digicelgroup.com/<path>
tikem.co ─────────┘        (Oracle VM, fixed IP, shared secret)                    (or sandbox.…)
```

The customer's payment page (`/Moncash-middleware/Payment/Redirect`) is opened
by the customer's browser, so it is never relayed and whitelisting doesn't
affect it.

## What the relay does

`voice-bridge/src/moncash-relay.ts` is mounted at `/moncash` in the
voice-bridge Express app. Caddy already proxies everything on
`voice.edlight.org` to that app, so DNS, ports and the Oracle Security List
stay as they are (443 is already open).

- **Upstreams:** two hosts only. `live` goes to `moncashbutton.digicelgroup.com` and `sandbox` goes to `sandbox.moncashbutton.digicelgroup.com`.
- **Paths:** only `/Api/…`, `/MerChantApi/…` and `/Moncash-middleware/Checkout/…` are forwarded. Anything else gets a 403, and there is no open proxy.
- **Secret:** every request needs `x-moncash-relay-secret: $MONCASH_RELAY_SECRET`. The comparison is constant-time. The relay refuses to work (503) if the secret is missing or shorter than 24 characters.
- **Headers:** `Authorization`, `Content-Type`, `Accept` and the body are passed through unchanged. Cookies and the relay secret never reach Digicel.
- **Logs:** nothing secret is logged. App logs show only the status, method, env, the first two path segments and the duration. Caddy's access log drops the secret header and shortens `/moncash/…` paths. Caddy already redacts `Authorization`.
- **Limits:** 256 kB maximum body, 20 s timeout (`MONCASH_RELAY_TIMEOUT_MS`). Responses are `Cache-Control: no-store`.
- **Health:**
  - `GET /moncash/health` returns up/configured and needs no secret.
  - With the secret and `?upstream=1&env=live`, it also sends Digicel an unauthenticated token request and reports the status Digicel returns. 401 means Digicel accepted the connection from this IP. 403 or a timeout means the IP is probably not whitelisted.

Tests: `cd voice-bridge && npm test`.

## Client side (the 3 apps)

Each app has an optional pair of env vars:

| Var | Value |
|---|---|
| `MONCASH_API_BASE_URL` | `https://voice.edlight.org/moncash` |
| `MONCASH_RELAY_SECRET` | the same secret as on the VM |

When **both** are set, every server-side MonCash call is rewritten to the relay.
When either is missing, the app calls Digicel directly as before. That makes it
safe to merge the app changes before the relay is live.

| App (repo / Vercel project) | Where |
|---|---|
| edlight.org (EdLight-Initiative / `edlight-initiative`) | `lib/moncash-dispatch.ts`: `moncashFetch`. The daily `/api/cron/moncash-health` also checks the relay. |
| code.edlight.org (code / `code`) | `src/lib/moncash/relay.ts`. When the relay is on, moncash-sdk's request method is swapped for a relayed copy. |
| tikem.co (Tikem / `tikem`) | `lib/moncash-relay.ts`, used by every fetch in `lib/moncash.ts` and `lib/moncash-button.ts`. |

## Runbook

### 1. Reserve the VM's public IP (Oracle console). Do this first.

**Done on Dec 24 2026.** The VM's public IP is now the reserved **147.15.133.107**
(named `sandra-vm-ip`; the old ephemeral 148.116.73.229 was released), and
voice.edlight.org points at it. These steps are kept in case the VM is rebuilt.

1. Go to OCI console → **Networking → IP management → Reserved public IPs → Reserve public IP address**, in the same compartment and region as the VM.
2. Go to **Compute → Instances → (the VM) → Attached VNICs → primary VNIC → IPv4 addresses**. On the primary private IP, choose **Edit**:
   1. Set the public IP to *No public IP* and save.
   2. Edit again and choose **Reserved public IP** (the one you just made).

   Oracle can't convert an ephemeral IP to reserved in place, so **the IP will change**.
3. Update the DNS A record for `voice.edlight.org` to the new IP. Caddy renews TLS by itself, because the hostname is the same.
4. From the VM, run `curl -s ifconfig.me`. It must print the reserved IP: that is the IP Digicel sees.

Expect a few minutes of downtime for the voice bridge.

### 2. Deploy the relay (no SSH key needed)

The existing GitHub Actions workflow (`.github/workflows/deploy-voice-bridge.yml`)
deploys over SSH with the `VM_SSH_KEY` repo secret.

1. Make a secret: `openssl rand -hex 32`.
2. Add it as a repo secret on the sandra repo: `gh secret set MONCASH_RELAY_SECRET`.
3. Merge the `feat/moncash-relay` PR. A push to `main` that touches `voice-bridge/**` runs the deploy. It:
   - sends the secret to the VM over SSH stdin;
   - writes `MONCASH_RELAY_SECRET=…` into `voice-bridge/.env` (mode 600);
   - rebuilds and restarts the container;
   - runs `caddy reload` so the new log filter applies.

   You can also re-run it by hand with **Actions → Deploy Voice Bridge → Run workflow**.
4. Check it:
   ```bash
   curl -s https://voice.edlight.org/moncash/health
   # {"status":"ok","service":"moncash-relay","configured":true}
   curl -s -H "x-moncash-relay-secret: $SECRET" "https://voice.edlight.org/moncash/health?upstream=1&env=live"
   # upstream.status 401 = Digicel reachable from the VM
   ```

**Manual alternative** (only if Actions is unavailable and someone has the VM SSH key):

```bash
cd /opt/sandra/repo
git pull
echo 'MONCASH_RELAY_SECRET=…' >> voice-bridge/.env
docker compose -f voice-bridge/docker-compose.yml up -d --build voice-bridge
docker compose -f voice-bridge/docker-compose.yml exec caddy caddy reload --config /etc/caddy/Caddyfile
```

The Caddyfile log filter was not validated locally (no caddy/docker on the dev
Mac). The deploy's `caddy reload` fails loudly if it is wrong, and Caddy then
keeps running the old config.

### 3. Point the apps at the relay (Vercel)

For each project (`edlight-initiative`, `code`, `tikem`), in Production:

```bash
printf '%s' 'https://voice.edlight.org/moncash' | vercel env add MONCASH_API_BASE_URL production
printf '%s' "$SECRET"                           | vercel env add MONCASH_RELAY_SECRET production
```

Then redeploy production. Env changes only apply to new deployments.

Do this as soon as step 2 checks out, **before** Digicel enforces the
whitelist. Real traffic then proves the relay path while direct calls would
still work.

Check:
- the next edlight.org MonCash health cron (or call it with `CRON_SECRET`) shows `relay.ok: true`;
- one small real payment on Tikèm and one on Code complete and land back on the right app.

### 4. Digicel's whitelisting form

Fill `MonCash_Button_IP_Whitelisting_Form.xlsx` (attached to Pradley Theodore's
Dec 2026 email thread) with the **reserved IP from step 1**, then send it back
on that thread. One IP covers all three apps, because they share the PANTHEON
SERVICES merchant account.

### Rollback

Unset `MONCASH_API_BASE_URL` (or `MONCASH_RELAY_SECRET`) on the Vercel project
and redeploy. That app then calls Digicel directly again. This only works
until Digicel enforces the whitelist, because after that, direct calls from
Vercel are blocked.

To stop the relay itself, remove `MONCASH_RELAY_SECRET` from `voice-bridge/.env`
and restart the container. The relay then answers 503.

### Things to know

- **Single point of failure:** while the relay is on, MonCash payments on all three apps depend on the VM. The daily health cron on edlight.org emails `MONCASH_ALERT_INBOX` when the relay is down or Digicel stops answering it.
- **Secret rotation:**
  1. Set the new value as the GitHub secret, re-run the deploy, and update the 3 Vercel projects.
  2. Redeploy the apps.

  Calls fail with 401 between the VM change and the app redeploys, so do it at a quiet hour.


## Pinned VM host key (required before the relay secret is sent)
The deploy workflow only sends `MONCASH_RELAY_SECRET` to a VM whose SSH host key matches the `VM_SSH_KNOWN_HOSTS` repo secret. Set it once (and again if the VM is rebuilt or its IP changes):

```
gh secret set VM_SSH_KNOWN_HOSTS -R edlinitiative/sandra --body "147.15.133.107 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIE5UOYr8oiOB2UEwGnoQ/o60vTCiVxIm9Atd342PzXU/"
```
(ed25519 host key read on Dec 24 2026, unchanged after the IP moved to 147.15.133.107; if the IP changes again, re-read it with `ssh-keyscan -t ed25519 <new IP>` and compare it with a login you trust.)

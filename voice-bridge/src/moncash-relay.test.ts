import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { createMonCashRelay, isAllowedUpstreamPath, SECRET_HEADER, type MonCashRelayOptions } from './moncash-relay'

const SECRET = 'test-secret-0123456789abcdefghij'

interface Call {
  url: string
  init: RequestInit
}

async function withRelay(
  opts: Partial<MonCashRelayOptions>,
  run: (base: string, calls: Call[], logs: string[]) => Promise<void>,
  upstream: (url: string, init: RequestInit) => Promise<Response> = async () =>
    new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'x=1' } }),
) {
  const calls: Call[] = []
  const logs: string[] = []
  const app = express()
  app.use(
    '/moncash',
    createMonCashRelay({
      secret: SECRET,
      log: (l) => logs.push(l),
      fetchImpl: (async (url: string | URL, init: RequestInit = {}) => {
        calls.push({ url: String(url), init })
        return upstream(String(url), init)
      }) as typeof fetch,
      ...opts,
    }),
  )
  const server = app.listen(0)
  await new Promise((r) => server.once('listening', r))
  const { port } = server.address() as AddressInfo
  try {
    await run(`http://127.0.0.1:${port}/moncash`, calls, logs)
  } finally {
    await new Promise((r) => server.close(r))
  }
}

test('forwards a token request to the live host with auth and body unchanged', async () => {
  await withRelay({}, async (base, calls, logs) => {
    const res = await fetch(`${base}/live/Api/oauth/token`, {
      method: 'POST',
      headers: {
        [SECRET_HEADER]: SECRET,
        Authorization: 'Basic Y2xpZW50OnNlY3JldA==',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: 'should-not-pass=1',
      },
      body: 'scope=read,write&grant_type=client_credentials',
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-moncash-relay'), '1')
    assert.equal(res.headers.get('set-cookie'), null)
    assert.deepEqual(await res.json(), { ok: true })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://moncashbutton.digicelgroup.com/Api/oauth/token')
    const h = calls[0].init.headers as Record<string, string>
    assert.equal(h.authorization, 'Basic Y2xpZW50OnNlY3JldA==')
    assert.equal(h['content-type'], 'application/x-www-form-urlencoded')
    assert.equal(h.cookie, undefined)
    assert.equal(h[SECRET_HEADER], undefined, 'the relay secret is never sent to Digicel')
    assert.equal(Buffer.from(calls[0].init.body as Buffer).toString(), 'scope=read,write&grant_type=client_credentials')
    // Nothing secret in the logs.
    assert.ok(logs.every((l) => !l.includes('Y2xpZW50') && !l.includes('client_credentials') && !l.includes(SECRET)))
  })
})

test('routes sandbox requests and keeps the query string', async () => {
  await withRelay({}, async (base, calls) => {
    const res = await fetch(`${base}/sandbox/Moncash-middleware/Checkout/Rest/abc123?x=1`, {
      method: 'POST',
      headers: { [SECRET_HEADER]: SECRET, 'Content-Type': 'application/json' },
      body: '{"amount":50}',
    })
    assert.equal(res.status, 200)
    assert.equal(calls[0].url, 'https://sandbox.moncashbutton.digicelgroup.com/Moncash-middleware/Checkout/Rest/abc123?x=1')
    const enc = await fetch(`${base}/live/Moncash-middleware/Checkout/Rest/ab%2Bc%2Fd%3D/Payment/Order/`, {
      method: 'POST',
      headers: { [SECRET_HEADER]: SECRET },
    })
    assert.equal(enc.status, 200)
    assert.equal(calls[1].url, 'https://moncashbutton.digicelgroup.com/Moncash-middleware/Checkout/Rest/ab%2Bc%2Fd%3D/Payment/Order/')
  })
})

test('passes Digicel error statuses through', async () => {
  await withRelay(
    {},
    async (base) => {
      const res = await fetch(`${base}/live/Api/v1/RetrieveOrderPayment`, {
        method: 'POST',
        headers: { [SECRET_HEADER]: SECRET, Authorization: 'Bearer t', 'Content-Type': 'application/json' },
        body: '{"orderId":"x"}',
      })
      assert.equal(res.status, 404)
      assert.deepEqual(await res.json(), { status: 404, message: 'not found' })
    },
    async () => new Response(JSON.stringify({ status: 404, message: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } }),
  )
})

test('rejects a missing or wrong secret without calling Digicel', async () => {
  await withRelay({}, async (base, calls) => {
    const none = await fetch(`${base}/live/Api/oauth/token`, { method: 'POST' })
    assert.equal(none.status, 401)
    const wrong = await fetch(`${base}/live/Api/oauth/token`, { method: 'POST', headers: { [SECRET_HEADER]: 'nope' } })
    assert.equal(wrong.status, 401)
    assert.equal(calls.length, 0)
  })
})

test('refuses to run with no (or a too short) secret configured', async () => {
  await withRelay({ secret: 'short' }, async (base, calls) => {
    const res = await fetch(`${base}/live/Api/oauth/token`, { method: 'POST', headers: { [SECRET_HEADER]: 'short' } })
    assert.equal(res.status, 503)
    assert.equal(calls.length, 0)
  })
})

test('is not an open proxy: unknown env, other paths and methods are refused', async () => {
  await withRelay({}, async (base, calls) => {
    const h = { [SECRET_HEADER]: SECRET }
    assert.equal((await fetch(`${base}/evil/Api/oauth/token`, { method: 'POST', headers: h })).status, 404)
    assert.equal((await fetch(`${base}/live/admin`, { headers: h })).status, 403)
    assert.equal((await fetch(`${base}/live/Moncash-middleware/Payment/Redirect?token=x`, { headers: h })).status, 403)
    assert.equal((await fetch(`${base}/live/Api/%2e%2e/secret`, { headers: h })).status, 403)
    assert.equal((await fetch(`${base}/live/Api/v1/x`, { method: 'DELETE', headers: h })).status, 405)
    assert.equal(calls.length, 0)
  })
})

test('caps the body size', async () => {
  await withRelay({ bodyLimit: '1kb' }, async (base, calls) => {
    const res = await fetch(`${base}/live/Api/v1/CreatePayment`, {
      method: 'POST',
      headers: { [SECRET_HEADER]: SECRET, 'Content-Type': 'application/json' },
      body: 'x'.repeat(5000),
    })
    assert.equal(res.status, 413)
    assert.equal(calls.length, 0)
  })
})

test('answers 504 when Digicel times out', async () => {
  await withRelay(
    { timeoutMs: 50 },
    async (base) => {
      const res = await fetch(`${base}/live/Api/oauth/token`, { method: 'POST', headers: { [SECRET_HEADER]: SECRET } })
      assert.equal(res.status, 504)
    },
    (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })))
      }),
  )
})

test('health: shallow without the secret, upstream check with it', async () => {
  await withRelay(
    {},
    async (base, calls) => {
      const shallow = await fetch(`${base}/health?upstream=1`)
      assert.deepEqual(await shallow.json(), { status: 'ok', service: 'moncash-relay', configured: true })
      assert.equal(calls.length, 0)
      const deep = await fetch(`${base}/health?upstream=1`, { headers: { [SECRET_HEADER]: SECRET } })
      const body = (await deep.json()) as { upstream: { env: string; status: number } }
      assert.equal(body.upstream.env, 'live')
      assert.equal(body.upstream.status, 401)
      assert.equal(calls[0].url, 'https://moncashbutton.digicelgroup.com/Api/oauth/token')
    },
    async () => new Response('{}', { status: 401 }),
  )
})

test('path allowlist', () => {
  assert.ok(isAllowedUpstreamPath('/Api/oauth/token'))
  assert.ok(isAllowedUpstreamPath('/Api/v1/RetrieveTransactionPayment'))
  assert.ok(isAllowedUpstreamPath('/MerChantApi/V1/CheckPayment'))
  assert.ok(isAllowedUpstreamPath('/Moncash-middleware/Checkout/abc/Payment/Order/'))
  assert.ok(isAllowedUpstreamPath('/Moncash-middleware/Checkout/Rest/ab+c/d=='))
  assert.ok(isAllowedUpstreamPath('/Moncash-middleware/Checkout/Rest/ab%2Bc%2Fd%3D%3D'))
  assert.ok(!isAllowedUpstreamPath('/Api/v1/x+y'))
  assert.ok(!isAllowedUpstreamPath('/Moncash-middleware/Checkout/%2e%2e/x'))
  assert.ok(!isAllowedUpstreamPath('/Moncash-middleware/Payment/Redirect'))
  assert.ok(!isAllowedUpstreamPath('/Api/../x'))
  assert.ok(!isAllowedUpstreamPath('//evil.com/Api/x'))
  assert.ok(!isAllowedUpstreamPath('/'))
})

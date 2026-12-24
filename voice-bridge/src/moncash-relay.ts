import crypto from 'node:crypto'
import express, { type NextFunction, type Request, type Response, type Router } from 'express'

/**
 * MonCash relay.
 *
 * Digicel only accepts MonCash Button API calls from whitelisted IPs. Our apps
 * run on Vercel, which has no fixed outbound IP, so their server-side MonCash
 * calls go through this relay. The relay runs on the Oracle VM behind
 * voice.edlight.org, so Digicel only has to whitelist that one VM IP.
 *
 *   POST https://voice.edlight.org/moncash/live/Api/oauth/token
 *     -> POST https://moncashbutton.digicelgroup.com/Api/oauth/token
 *
 * It is NOT an open proxy:
 *   - there are only two upstream hosts (live, sandbox);
 *   - it only forwards to the API path prefixes the apps use;
 *   - each request must carry the shared secret (MONCASH_RELAY_SECRET) in
 *     the x-moncash-relay-secret header.
 *
 * Authorization headers and bodies are passed through unchanged and are never
 * logged. The customer's payment page (/Moncash-middleware/Payment/Redirect)
 * is opened by the customer's browser and never goes through the relay.
 */

export const MONCASH_UPSTREAMS = {
  live: 'https://moncashbutton.digicelgroup.com',
  sandbox: 'https://sandbox.moncashbutton.digicelgroup.com',
} as const

export type MonCashEnv = keyof typeof MONCASH_UPSTREAMS

export const SECRET_HEADER = 'x-moncash-relay-secret'

// Server-to-server paths the apps call. Everything else is refused.
// Checkout paths carry the merchant business key, which can be raw base64 (+ / =)
// or percent-encoded, so that branch allows those characters too.
const ALLOWED_PATH = /^\/(?:Api|MerChantApi)\/[A-Za-z0-9/_\-.]*$|^\/Moncash-middleware\/Checkout\/[A-Za-z0-9/_\-.=%+]*$/

const FORWARDED_REQUEST_HEADERS = ['authorization', 'content-type', 'accept', 'accept-language']
const FORWARDED_RESPONSE_HEADERS = ['content-type', 'cache-control', 'location']

const MIN_SECRET_LENGTH = 24

export interface MonCashRelayOptions {
  secret?: string
  timeoutMs?: number
  bodyLimit?: string
  fetchImpl?: typeof fetch
  log?: (line: string) => void
}

function secretsMatch(given: string, expected: string): boolean {
  // Hash both sides so the comparison is constant-time and length-independent.
  const a = crypto.createHash('sha256').update(given).digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

/** Only the first two path segments, so a business key or token in the path never reaches the logs. */
function redactPath(path: string): string {
  return path.split('/').slice(0, 3).join('/') + (path.split('/').length > 3 ? '/…' : '')
}

export function isAllowedUpstreamPath(path: string): boolean {
  if (!path.startsWith('/')) return false
  // No traversal: no "..", no encoded dots or backslashes, no leading "//" (scheme-relative).
  // The target origin is checked again after the URL is built.
  if (path.startsWith('//') || path.includes('..') || /%2e|%5c|%00/i.test(path)) return false
  return ALLOWED_PATH.test(path)
}

export function createMonCashRelay(options: MonCashRelayOptions = {}): Router {
  const secret = options.secret ?? process.env.MONCASH_RELAY_SECRET ?? ''
  const timeoutMs = options.timeoutMs ?? Number(process.env.MONCASH_RELAY_TIMEOUT_MS || 20_000)
  const fetchImpl = options.fetchImpl ?? fetch
  const log = options.log ?? ((line: string) => console.log(new Date().toISOString(), line))
  const configured = secret.length >= MIN_SECRET_LENGTH

  const router = express.Router()

  // Shallow health check: no secret needed, reveals nothing but "up" and "configured".
  // With the secret and ?upstream=1 it also checks that Digicel answers from this IP.
  router.get('/health', async (req: Request, res: Response) => {
    const given = req.get(SECRET_HEADER)
    const authed = configured && typeof given === 'string' && secretsMatch(given, secret)
    if (req.query.upstream !== '1' || !authed) {
      res.set('Cache-Control', 'no-store').json({ status: 'ok', service: 'moncash-relay', configured })
      return
    }
    const env: MonCashEnv = req.query.env === 'sandbox' ? 'sandbox' : 'live'
    const started = Date.now()
    try {
      // An unauthenticated token request: Digicel answers 401 when it accepts the
      // connection, and refuses (or 403s) when this IP is not whitelisted.
      const upstream = await fetchImpl(`${MONCASH_UPSTREAMS[env]}/Api/oauth/token`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)),
      })
      res.set('Cache-Control', 'no-store').json({
        status: 'ok',
        service: 'moncash-relay',
        configured,
        upstream: { env, status: upstream.status, ms: Date.now() - started },
      })
    } catch (err) {
      res.status(502).set('Cache-Control', 'no-store').json({
        status: 'error',
        service: 'moncash-relay',
        configured,
        upstream: { env, error: (err as Error).name, ms: Date.now() - started },
      })
    }
  })

  // Check the secret before reading any body, so strangers can't make us buffer uploads.
  const requireSecret = (req: Request, res: Response, next: NextFunction) => {
    res.set('Cache-Control', 'no-store')
    if (!configured) {
      res.status(503).json({ error: 'relay_not_configured' })
      return
    }
    const given = req.get(SECRET_HEADER)
    if (typeof given !== 'string' || !secretsMatch(given, secret)) {
      log(`[moncash-relay] 401 ${req.method} ${String(req.params.env).slice(0, 16)}`)
      res.status(401).json({ error: 'unauthorized' })
      return
    }
    next()
  }

  router.all(
    '/:env/*',
    requireSecret,
    express.raw({ type: () => true, limit: options.bodyLimit ?? '256kb' }),
    async (req: Request, res: Response) => {
      const started = Date.now()
      const env = req.params.env as MonCashEnv

      if (!Object.prototype.hasOwnProperty.call(MONCASH_UPSTREAMS, env)) {
        res.status(404).json({ error: 'unknown_env' })
        return
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.status(405).json({ error: 'method_not_allowed' })
        return
      }

      // Use the raw URL so the path and query reach Digicel exactly as the app sent them.
      const prefix = `/${env}`
      const raw = req.url.startsWith(prefix) ? req.url.slice(prefix.length) : ''
      const [path, query] = raw.split(/\?(.*)/s, 2)
      if (!isAllowedUpstreamPath(path)) {
        log(`[moncash-relay] 403 ${req.method} ${env} ${redactPath(path)}`)
        res.status(403).json({ error: 'path_not_allowed' })
        return
      }
      const base = MONCASH_UPSTREAMS[env]
      const target = new URL(path + (query ? `?${query}` : ''), base)
      if (target.origin !== base) {
        res.status(403).json({ error: 'path_not_allowed' })
        return
      }

      const headers: Record<string, string> = {}
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = req.get(name)
        if (value) headers[name] = value
      }
      const body = Buffer.isBuffer(req.body) && req.body.length > 0 ? req.body : undefined

      try {
        const upstream = await fetchImpl(target, {
          method: req.method,
          headers,
          body: req.method === 'POST' ? body : undefined,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          })
        const buf = Buffer.from(await upstream.arrayBuffer())
        for (const name of FORWARDED_RESPONSE_HEADERS) {
          const value = upstream.headers.get(name)
          if (value) res.set(name, value)
        }
        res.set('Cache-Control', 'no-store')
        res.set('x-moncash-relay', '1')
        res.status(upstream.status).send(buf)
        log(`[moncash-relay] ${upstream.status} ${req.method} ${env} ${redactPath(path)} ${Date.now() - started}ms`)
      } catch (err) {
        const timedOut = (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError'
        log(`[moncash-relay] ${timedOut ? 504 : 502} ${req.method} ${env} ${redactPath(path)} ${(err as Error).name}`)
        res.status(timedOut ? 504 : 502).json({ error: timedOut ? 'upstream_timeout' : 'upstream_unreachable' })
      }
    },
  )

  // Body too large or unreadable: answer with JSON and keep the stack trace (and any body) out of the logs.
  router.use((err: { status?: number; type?: string }, req: Request, res: Response, _next: NextFunction) => {
    const status = err.status === 413 ? 413 : 400
    log(`[moncash-relay] ${status} ${req.method} ${err.type ?? 'bad_request'}`)
    res.status(status).set('Cache-Control', 'no-store').json({ error: status === 413 ? 'body_too_large' : 'bad_request' })
  })

  return router
}

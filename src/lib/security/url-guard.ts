/**
 * SSRF guard for tools that fetch a URL supplied by a user (or by the model on
 * a user's behalf), e.g. summarizeDocument type='url'.
 *
 * Rules:
 *   - only http: / https:
 *   - no userinfo (`https://en.wikipedia.org@169.254.169.254/`)
 *   - only the default ports (80 / 443)
 *   - hostname must not be an internal name (localhost, *.internal, *.local,
 *     single-label names, DNS-rebinding helpers like nip.io / localtest.me /
 *     rbndr.us) or one of our own internal hosts (voice.edlight.org, ...)
 *   - IP literals — including the decimal / hex / octal forms, which the WHATWG
 *     URL parser normalises to dotted quads — and every address the hostname
 *     resolves to must be public unicast (no private, loopback, link-local,
 *     CGNAT, multicast, unspecified, reserved, documentation or metadata
 *     ranges; IPv4-mapped / NAT64 / 6to4 IPv6 forms are unwrapped and checked
 *     as IPv4)
 *   - redirects are followed by hand (max 3) and every hop is re-validated
 *   - the TCP connection is pinned to the address that passed validation (the
 *     check runs inside the socket's DNS lookup), so a rebinding DNS server
 *     cannot swap in an internal address between check and connect
 *   - response size and total time are capped
 */

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import type { LookupFunction } from 'node:net';

// ─── Errors ──────────────────────────────────────────────────────────────────

export class UnsafeUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

// ─── IP classification ───────────────────────────────────────────────────────

/** Parse a dotted-quad IPv4 string to a 32-bit unsigned number. */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function inV4Cidr(ipInt: number, base: string, bits: number): boolean {
  const baseInt = ipv4ToInt(base)!;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : (~((1 << (32 - bits)) - 1)) >>> 0;
  return ((ipInt & mask) >>> 0) === ((baseInt & mask) >>> 0);
}

/** IPv4 ranges that are never a legitimate public web server. */
const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network" / unspecified
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, incl. cloud metadata 169.254.169.254
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

export function isBlockedIPv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true; // unparsable → refuse
  return BLOCKED_V4.some(([base, bits]) => inV4Cidr(n, base, bits));
}

/** Expand an IPv6 string (no brackets, optional zone id) to 8 16-bit groups. */
function expandIPv6(input: string): number[] | null {
  let ip = input.split('%')[0]!.toLowerCase();
  // Embedded dotted IPv4 tail (e.g. ::ffff:169.254.169.254)
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    ip = `${ip.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function groupsToV4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

export function isBlockedIPv6(ip: string): boolean {
  const g = expandIPv6(ip);
  if (!g) return true; // unparsable → refuse

  const allZero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);

  // ::/128 unspecified, ::1 loopback, ::/96 IPv4-compatible (deprecated)
  if (allZero(0, 6)) return true;
  // ::ffff:0:0/96 IPv4-mapped → judge the embedded IPv4
  if (allZero(0, 5) && g[5] === 0xffff) return isBlockedIPv4(groupsToV4(g[6]!, g[7]!));
  // ::ffff:0:0:0/96 IPv4-translated (SIIT)
  if (allZero(0, 4) && g[4] === 0xffff && g[5] === 0) return true;
  // 64:ff9b::/96 and 64:ff9b:1::/48 NAT64 → judge the embedded IPv4 (be strict: block local-use prefix)
  if (g[0] === 0x64 && g[1] === 0xff9b) {
    if (g[2] === 1) return true;
    return isBlockedIPv4(groupsToV4(g[6]!, g[7]!));
  }
  // 100::/64 discard-only
  if (g[0] === 0x100 && allZero(1, 4)) return true;
  // 2001::/23 IETF protocol assignments (incl. Teredo 2001::/32, ORCHID)
  if (g[0] === 0x2001 && g[1]! < 0x200) return true;
  // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;
  // 2002::/16 6to4 → can wrap any IPv4; refuse outright
  if (g[0] === 0x2002) return true;
  // 3fff::/20 documentation (RFC 9637)
  if (g[0] === 0x3fff && g[1]! < 0x1000) return true;
  // fc00::/7 unique local (incl. AWS fd00:ec2::254 metadata)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local, fec0::/10 site-local (deprecated)
  if ((g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((g[0]! & 0xff00) === 0xff00) return true;
  return false;
}

/** True when `ip` (v4 or v6 literal) must not be contacted. Non-IPs return true. */
export function isBlockedIp(ip: string): boolean {
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  const family = net.isIP(bare.split('%')[0]!);
  if (family === 4) return isBlockedIPv4(bare);
  if (family === 6) return isBlockedIPv6(bare);
  return true;
}

// ─── Hostname policy ─────────────────────────────────────────────────────────

/** Exact hostnames we never fetch. */
const BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'kubernetes.default',
  'kubernetes.default.svc',
]);

/** Our own internal services — the host and all of its subdomains are refused. */
const INTERNAL_HOST_ROOTS = ['voice.edlight.org'];

/**
 * Hostname suffixes we never fetch: internal TLDs and public "wildcard DNS"
 * services that resolve arbitrary names to arbitrary (often internal) IPs,
 * which are the standard DNS-rebinding / SSRF helpers.
 */
const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.corp',
  '.home',
  '.lan',
  '.arpa',
  '.svc',
  '.cluster.local',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.traefik.me',
  '.localtest.me',
  '.lvh.me',
  '.vcap.me',
  '.lacolhost.com',
  '.rbndr.us',
  '.1u.ms',
  '.fbi.com',
  '.burpcollaborator.net',
  '.oastify.com',
  '.interact.sh',
];

const BLOCKED_SUFFIX_ROOTS = new Set(
  BLOCKED_SUFFIXES.map((s) => s.slice(1)).filter((s) => s.includes('.')),
);

function extraBlockedHosts(): string[] {
  const out: string[] = [];
  const raw = process.env.SSRF_BLOCKED_HOSTS;
  if (raw) out.push(...raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  // Our own deployment / bridge hosts (best-effort; never block edlight.org itself)
  for (const v of [process.env.VOICE_BRIDGE_URL, process.env.NEXT_PUBLIC_APP_URL, process.env.NEXTAUTH_URL, process.env.AUTH_URL]) {
    if (!v) continue;
    try {
      const h = new URL(v).hostname.toLowerCase();
      if (h && h !== 'edlight.org' && h !== 'www.edlight.org') out.push(h);
    } catch {
      /* ignore malformed env */
    }
  }
  if (process.env.VERCEL_URL) out.push(process.env.VERCEL_URL.toLowerCase());
  return out;
}

export function isBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, ''); // strip trailing dot(s)
  if (!h) return true;
  if (BLOCKED_HOSTS.has(h)) return true;
  if (BLOCKED_SUFFIX_ROOTS.has(h)) return true;
  if (BLOCKED_SUFFIXES.some((s) => h.endsWith(s))) return true;
  // Single-label names resolve via search domains to internal hosts
  if (!h.includes('.')) return true;
  for (const extra of [...INTERNAL_HOST_ROOTS, ...extraBlockedHosts()]) {
    if (h === extra || h.endsWith(`.${extra}`)) return true;
  }
  return false;
}

// ─── URL validation (syntactic, no DNS) ──────────────────────────────────────

const ALLOWED_PORTS = new Set(['', '80', '443']);

/**
 * Parse and validate a URL without touching the network.
 * Throws UnsafeUrlError when the URL is not allowed.
 */
export function assertSafeUrlSyntax(raw: string, allowedPorts: ReadonlySet<string> = ALLOWED_PORTS): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new UnsafeUrlError('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UnsafeUrlError('Only http and https URLs are allowed');
  }
  if (url.username || url.password || /^[a-z]+:\/\/[^/?#]*@/i.test(raw.trim())) {
    throw new UnsafeUrlError('URLs with credentials are not allowed');
  }
  if (!allowedPorts.has(url.port)) {
    throw new UnsafeUrlError('Only the standard web ports are allowed');
  }
  const host = url.hostname;
  // WHATWG URL already turned decimal/hex/octal IPv4 into dotted quads.
  const bare = host.startsWith('[') ? host.slice(1, -1) : host;
  if (net.isIP(bare)) {
    if (isBlockedIp(bare)) throw new UnsafeUrlError('That address is not allowed');
    return url;
  }
  // Anything that still looks numeric was not a valid IP — refuse instead of
  // letting the resolver interpret it.
  if (/^[0-9.]+$/.test(bare) || /^0x[0-9a-f.]+$/i.test(bare)) {
    throw new UnsafeUrlError('That address is not allowed');
  }
  if (isBlockedHostname(bare)) {
    throw new UnsafeUrlError('That host is not allowed');
  }
  return url;
}

// ─── DNS resolution check ────────────────────────────────────────────────────

export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

/**
 * Policy applied to resolved addresses / ports. Production code always uses
 * DEFAULT_POLICY; tests may relax it to reach a local fixture server. IP
 * literals in the URL itself are always judged by isBlockedIp.
 */
export interface GuardPolicy {
  isAddressBlocked: (ip: string) => boolean;
  allowedPorts: ReadonlySet<string>;
}

export const DEFAULT_POLICY: GuardPolicy = { isAddressBlocked: isBlockedIp, allowedPorts: ALLOWED_PORTS };

const defaultResolver: Resolver = (hostname) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

/**
 * Full validation: syntax + every resolved address must be public.
 * Returns the parsed URL and the vetted addresses.
 */
export async function assertSafeUrl(
  raw: string,
  resolver: Resolver = defaultResolver,
  policy: GuardPolicy = DEFAULT_POLICY,
): Promise<{ url: URL; addresses: Array<{ address: string; family: number }> }> {
  const url = assertSafeUrlSyntax(raw, policy.allowedPorts);
  const bare = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (net.isIP(bare)) {
    return { url, addresses: [{ address: bare, family: net.isIP(bare) }] };
  }
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolver(bare);
  } catch {
    throw new UnsafeUrlError('Could not resolve host');
  }
  if (addresses.length === 0) throw new UnsafeUrlError('Could not resolve host');
  // Refuse if ANY record is internal: a mixed answer is a rebinding attempt.
  if (addresses.some((a) => policy.isAddressBlocked(a.address))) {
    throw new UnsafeUrlError('That host resolves to a non-public address');
  }
  return { url, addresses };
}

// ─── Safe fetch ──────────────────────────────────────────────────────────────

export interface SafeFetchOptions {
  maxRedirects?: number;
  timeoutMs?: number;
  maxBytes?: number;
  headers?: Record<string, string>;
  resolver?: Resolver;
  /** Tests only — see GuardPolicy. */
  policy?: GuardPolicy;
}

export interface SafeFetchResult {
  status: number;
  url: string;
  contentType: string;
  body: string;
}

/** Content types we are willing to read as text. */
function isTextual(contentType: string): boolean {
  if (!contentType) return true;
  const ct = contentType.toLowerCase();
  return (
    ct.startsWith('text/') ||
    ct.includes('json') ||
    ct.includes('xml') ||
    ct.includes('javascript')
  );
}

/**
 * Pinned lookup: re-resolves inside the socket connect and refuses any
 * internal address, so the address we connect to is the one we checked.
 */
function makePinnedLookup(resolver: Resolver, policy: GuardPolicy): LookupFunction {
  return ((hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const wantAll = typeof options === 'object' && options !== null && (options as { all?: boolean }).all;
    resolver(hostname)
      .then((addrs) => {
        if (addrs.length === 0 || addrs.some((a) => policy.isAddressBlocked(a.address))) {
          callback(new UnsafeUrlError('That host resolves to a non-public address'));
          return;
        }
        if (wantAll) callback(null, addrs);
        else callback(null, addrs[0]!.address, addrs[0]!.family);
      })
      .catch((err: unknown) => callback(err instanceof Error ? err : new Error('DNS lookup failed')));
  }) as unknown as LookupFunction;
}

interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function requestOnce(
  url: URL,
  opts: Required<Pick<SafeFetchOptions, 'maxBytes'>> & {
    headers: Record<string, string>;
    resolver: Resolver;
    policy: GuardPolicy;
    deadline: number;
    /** Overall abort signal shared by every hop (fires at the deadline). */
    signal: AbortSignal;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const remaining = opts.deadline - Date.now();
    if (remaining <= 0 || opts.signal.aborted) {
      reject(new UnsafeUrlError('Request timed out'));
      return;
    }
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      opts.signal.removeEventListener('abort', onAbort);
      fn();
    };
    // The socket `timeout` option below is only an idle timeout; this abort
    // enforces the overall deadline even against a slow-drip server.
    const onAbort = () => {
      const err = new UnsafeUrlError('Request timed out');
      settle(() => reject(err));
      req.destroy(err);
    };
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      {
        method: 'GET',
        headers: { 'Accept-Encoding': 'gzip, deflate, br', ...opts.headers },
        lookup: makePinnedLookup(opts.resolver, opts.policy),
        timeout: remaining,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // Redirect: do not read the body
        if (status >= 300 && status < 400) {
          // Close the connection instead of draining it: a redirect body can
          // be unbounded, and resume() would read all of it.
          const headers = res.headers;
          res.destroy();
          settle(() => resolve({ status, headers, body: Buffer.alloc(0) }));
          return;
        }
        res.on('error', (err: Error) => settle(() => reject(err)));
        const ct = String(res.headers['content-type'] ?? '');
        if (!isTextual(ct)) {
          res.destroy();
          settle(() => reject(new UnsafeUrlError(`Unsupported content type: ${ct.split(';')[0]}`)));
          return;
        }
        const declared = Number(res.headers['content-length'] ?? 0);
        if (declared && declared > opts.maxBytes * 4) {
          res.destroy();
          settle(() => reject(new UnsafeUrlError('Response too large')));
          return;
        }
        const enc = String(res.headers['content-encoding'] ?? '').toLowerCase();
        let stream: NodeJS.ReadableStream = res;
        if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
        else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
        else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());

        const chunks: Buffer[] = [];
        let size = 0;
        const finish = () => {
          settle(() => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
        };
        stream.on('data', (chunk: Buffer) => {
          if (settled) return;
          size += chunk.length;
          if (size > opts.maxBytes) {
            // Keep what we have (truncate) and stop reading.
            chunks.push(chunk.subarray(0, chunk.length - (size - opts.maxBytes)));
            finish();
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        stream.on('end', finish);
        stream.on('error', (err: Error) => settle(() => reject(err)));
      },
    );
    req.on('timeout', () => {
      req.destroy(new UnsafeUrlError('Request timed out'));
    });
    req.on('error', (err) => settle(() => reject(err)));
    opts.signal.addEventListener('abort', onAbort, { once: true });
    req.end();
  });
}

/**
 * Fetch a user-supplied URL safely. Follows up to `maxRedirects` redirects,
 * validating each hop. Returns the (possibly truncated) body as text.
 */
export async function safeFetchText(raw: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const maxRedirects = options.maxRedirects ?? 3;
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const resolver = options.resolver ?? defaultResolver;
  const policy = options.policy ?? DEFAULT_POLICY;
  const deadline = Date.now() + (options.timeoutMs ?? 10_000);
  const headers = { 'User-Agent': 'Sandra-AI-Agent/1.0', Accept: 'text/html,text/plain,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5', ...(options.headers ?? {}) };

  // One abort signal for the whole fetch: DNS checks and every redirect hop
  // share the same overall deadline.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
  const timedOut = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new UnsafeUrlError('Request timed out')), { once: true });
  });
  timedOut.catch(() => {}); // never an unhandled rejection
  const withDeadline = <T>(p: Promise<T>): Promise<T> => Promise.race([p, timedOut]);

  try {
    let current = raw;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const { url } = await withDeadline(assertSafeUrl(current, resolver, policy));
      const res = await requestOnce(url, { maxBytes, headers, resolver, policy, deadline, signal: controller.signal });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.location;
        if (!loc) throw new UnsafeUrlError(`Redirect without location (${res.status})`);
        if (hop === maxRedirects) throw new UnsafeUrlError('Too many redirects');
        current = new URL(Array.isArray(loc) ? loc[0]! : loc, url).toString();
        continue;
      }
      return {
        status: res.status,
        url: url.toString(),
        contentType: String(res.headers['content-type'] ?? ''),
        body: res.body.toString('utf8'),
      };
    }
    throw new UnsafeUrlError('Too many redirects');
  } finally {
    clearTimeout(timer);
  }
}

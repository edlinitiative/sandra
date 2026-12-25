/**
 * Server-issued identity for anonymous web chat visitors.
 *
 * Anonymous callers used to be identified by a `userId` the browser put in
 * the request body. Anyone who knew (or guessed) another user's id could send
 * it and act as that user. Now the server issues the visitor id itself, in an
 * httpOnly cookie signed with HMAC-SHA256 (AUTH_SECRET / NEXTAUTH_SECRET):
 *
 *   sandra_anon = <random>.<signature>     visitor id = "anon:<random>"
 *
 * The body `userId` is ignored for unauthenticated requests. The "anon:"
 * namespace can never collide with a real account's id or with a channel
 * external id (whatsapp:, instagram:, google:, …).
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createLogger } from '@/lib/utils';

const log = createLogger('security:anon-identity');

export const ANON_COOKIE_NAME = 'sandra_anon';
export const ANON_ID_PREFIX = 'anon:';
const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;
const SIGNING_CONTEXT = 'sandra-anon-visitor-v1:';
const RANDOM_RE = /^[A-Za-z0-9_-]{22,64}$/;

let ephemeralSecret: string | null = null;

function getSecret(): string {
  const configured = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET;
  if (configured) return configured;
  // No secret configured: sign with a per-process random key. Cookies then
  // stop verifying after a restart (visitors get a fresh id) but can never be
  // forged.
  if (!ephemeralSecret) {
    ephemeralSecret = randomBytes(32).toString('hex');
    log.warn('AUTH_SECRET/NEXTAUTH_SECRET not set — anonymous visitor cookies use a per-process key');
  }
  return ephemeralSecret;
}

function sign(random: string): string {
  return createHmac('sha256', getSecret()).update(SIGNING_CONTEXT + random).digest('base64url');
}

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/** Verify a raw cookie value; returns the visitor id or null. */
export function verifyAnonCookieValue(value: string | undefined): string | null {
  if (!value) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const random = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!RANDOM_RE.test(random)) return null;
  const expected = Buffer.from(sign(random));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return `${ANON_ID_PREFIX}${random}`;
}

/** The verified anonymous visitor id carried by this request, if any. */
export function readAnonVisitorId(request: Request): string | null {
  return verifyAnonCookieValue(readCookie(request.headers.get('cookie'), ANON_COOKIE_NAME));
}

export function isAnonVisitorId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(ANON_ID_PREFIX) && RANDOM_RE.test(id.slice(ANON_ID_PREFIX.length));
}

function isSecureRequest(request: Request): boolean {
  if (process.env.NODE_ENV === 'production') return true;
  try {
    if (new URL(request.url).protocol === 'https:') return true;
  } catch {
    /* relative / invalid url in tests */
  }
  return request.headers.get('x-forwarded-proto') === 'https';
}

export interface AnonVisitor {
  visitorId: string;
  /** Set-Cookie header value to attach to the response, when newly issued. */
  setCookie: string | null;
}

/** Mint a new visitor id + its Set-Cookie header. */
export function issueAnonVisitor(request: Request): AnonVisitor {
  const random = randomBytes(18).toString('base64url'); // 24 chars, 144 bits
  const value = `${random}.${sign(random)}`;
  const attrs = [
    `${ANON_COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${ONE_YEAR_SECONDS}`,
  ];
  if (isSecureRequest(request)) attrs.push('Secure');
  return { visitorId: `${ANON_ID_PREFIX}${random}`, setCookie: attrs.join('; ') };
}

/** The request's verified visitor id, or a newly issued one. */
export function getOrIssueAnonVisitor(request: Request): AnonVisitor {
  const existing = readAnonVisitorId(request);
  if (existing) return { visitorId: existing, setCookie: null };
  return issueAnonVisitor(request);
}

/** Attach the visitor cookie (if newly issued) to a response. */
export function withAnonCookie<T extends Response>(response: T, visitor: AnonVisitor | null): T {
  if (visitor?.setCookie) {
    try {
      response.headers.append('Set-Cookie', visitor.setCookie);
    } catch {
      // Immutable headers (should not happen for our own responses)
    }
  }
  return response;
}

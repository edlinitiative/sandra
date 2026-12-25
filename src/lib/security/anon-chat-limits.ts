/**
 * Server-side quotas for UNAUTHENTICATED chat traffic (public web chat,
 * streaming chat, anonymous voice chat).
 *
 * Signed-in users (NextAuth session, Bearer JWT, tenant API key) and the
 * channel webhooks (WhatsApp / Instagram / email / voice bridge) never go
 * through this module, so they are only subject to the limits that already
 * existed.
 *
 * Windows (all rolling, all env-tunable):
 *   - per anonymous visitor (userId ?? sessionId ?? IP):  N/hour, N/day
 *   - per IP (IPv6 grouped by /64):                       N/10 min, N/day
 *   - new anonymous identities per IP:                    N/hour
 *   - global anonymous replies (cost backstop):           N/day
 *
 * Storage: counts live in Postgres (AnalyticsEvent rows with
 * eventType='anon_chat_quota', IP and visitor stored as salted hashes) so the
 * limits hold across serverless instances. An in-memory copy is kept too; the
 * decision uses the higher of the two counts, and if the database is
 * unreachable the in-memory counts still apply.
 */

import { createHash } from 'node:crypto';
import { db } from '@/lib/db';
import { createLogger } from '@/lib/utils';

const log = createLogger('security:anon-chat-limits');

export const ANON_QUOTA_EVENT = 'anon_chat_quota';

// ─── Config ──────────────────────────────────────────────────────────────────

export interface AnonChatLimitConfig {
  enabled: boolean;
  visitorPerHour: number;
  visitorPerDay: number;
  ipPer10Min: number;
  ipPerDay: number;
  ipNewIdentitiesPerHour: number;
  globalPerDay: number;
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Read limits from env at call time so they can be tuned without a deploy of code. */
export function getAnonChatLimitConfig(): AnonChatLimitConfig {
  return {
    enabled: (process.env.ANON_CHAT_LIMITS_ENABLED ?? 'true').toLowerCase() !== 'false',
    visitorPerHour: intEnv('ANON_CHAT_MAX_PER_HOUR', 20),
    visitorPerDay: intEnv('ANON_CHAT_MAX_PER_DAY', 60),
    ipPer10Min: intEnv('ANON_CHAT_IP_MAX_PER_10MIN', 30),
    ipPerDay: intEnv('ANON_CHAT_IP_MAX_PER_DAY', 100),
    ipNewIdentitiesPerHour: intEnv('ANON_CHAT_IP_NEW_IDENTITIES_PER_HOUR', 10),
    globalPerDay: intEnv('ANON_CHAT_GLOBAL_MAX_PER_DAY', 2000),
  };
}

// ─── Identity helpers ────────────────────────────────────────────────────────

/**
 * Best client IP for a request. On Vercel `x-real-ip` / `x-vercel-forwarded-for`
 * are set by the platform; `x-forwarded-for` is a fallback.
 */
export function getClientIp(request: Request): string {
  const h = request.headers;
  return (
    h.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() ||
    h.get('x-real-ip')?.trim() ||
    h.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    '127.0.0.1'
  );
}

/** Group IPv6 by /64 so one host can't rotate through its own prefix. */
export function normalizeIpForLimit(ip: string): string {
  if (!ip.includes(':')) return ip;
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) return ip.slice(7);
  const halves = ip.toLowerCase().split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const groups = [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail];
  return `${groups.slice(0, 4).map((g) => g || '0').join(':')}::/64`;
}

function hashKey(kind: string, value: string): string {
  const salt = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET ?? 'sandra-anon-limits';
  return createHash('sha256').update(`${kind}:${salt}:${value}`).digest('hex').slice(0, 32);
}

// ─── Store ───────────────────────────────────────────────────────────────────

export interface QuotaCounts {
  visitorHour: number;
  visitorDay: number;
  ip10Min: number;
  ipDay: number;
  ipIdentitiesHour: number;
  visitorSeenForIpHour: boolean;
  globalDay: number;
}

export interface AnonQuotaStore {
  counts(visitor: string, ip: string, now: number): Promise<QuotaCounts>;
  record(visitor: string, ip: string, now: number): Promise<void>;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TEN_MIN = 10 * 60 * 1000;

/** In-memory store (per instance). */
export class MemoryAnonQuotaStore implements AnonQuotaStore {
  private events: Array<{ v: string; ip: string; t: number }> = [];

  private prune(now: number) {
    if (this.events.length && this.events[0]!.t <= now - DAY) {
      this.events = this.events.filter((e) => e.t > now - DAY);
    }
  }

  async counts(visitor: string, ip: string, now: number): Promise<QuotaCounts> {
    this.prune(now);
    const c: QuotaCounts = {
      visitorHour: 0,
      visitorDay: 0,
      ip10Min: 0,
      ipDay: 0,
      ipIdentitiesHour: 0,
      visitorSeenForIpHour: false,
      globalDay: this.events.length,
    };
    const ids = new Set<string>();
    for (const e of this.events) {
      if (e.v === visitor) {
        c.visitorDay++;
        if (e.t > now - HOUR) c.visitorHour++;
      }
      if (e.ip === ip) {
        c.ipDay++;
        if (e.t > now - TEN_MIN) c.ip10Min++;
        if (e.t > now - HOUR) {
          ids.add(e.v);
          if (e.v === visitor) c.visitorSeenForIpHour = true;
        }
      }
    }
    c.ipIdentitiesHour = ids.size;
    return c;
  }

  async record(visitor: string, ip: string, now: number): Promise<void> {
    this.events.push({ v: visitor, ip, t: now });
  }

  clear() {
    this.events = [];
  }
}

/** Postgres store backed by AnalyticsEvent rows (no schema change needed). */
export class PrismaAnonQuotaStore implements AnonQuotaStore {
  async counts(visitor: string, ip: string, now: number): Promise<QuotaCounts> {
    const day = new Date(now - DAY);
    const hour = new Date(now - HOUR);
    const tenMin = new Date(now - TEN_MIN);
    const rows = await db.$queryRaw<Array<Record<string, bigint | number | boolean | null>>>`
      SELECT
        COUNT(*) FILTER (WHERE data->>'v' = ${visitor} AND "createdAt" > ${hour}) AS "visitorHour",
        COUNT(*) FILTER (WHERE data->>'v' = ${visitor}) AS "visitorDay",
        COUNT(*) FILTER (WHERE data->>'ip' = ${ip} AND "createdAt" > ${tenMin}) AS "ip10Min",
        COUNT(*) FILTER (WHERE data->>'ip' = ${ip}) AS "ipDay",
        COUNT(DISTINCT data->>'v') FILTER (WHERE data->>'ip' = ${ip} AND "createdAt" > ${hour}) AS "ipIdentitiesHour",
        COALESCE(BOOL_OR(data->>'ip' = ${ip} AND data->>'v' = ${visitor} AND "createdAt" > ${hour}), false) AS "visitorSeenForIpHour",
        COUNT(*) AS "globalDay"
      FROM "AnalyticsEvent"
      WHERE "eventType" = ${ANON_QUOTA_EVENT} AND "createdAt" > ${day}
    `;
    const r = rows[0] ?? {};
    const n = (k: string) => Number(r[k] ?? 0);
    return {
      visitorHour: n('visitorHour'),
      visitorDay: n('visitorDay'),
      ip10Min: n('ip10Min'),
      ipDay: n('ipDay'),
      ipIdentitiesHour: n('ipIdentitiesHour'),
      visitorSeenForIpHour: Boolean(r['visitorSeenForIpHour']),
      globalDay: n('globalDay'),
    };
  }

  async record(visitor: string, ip: string, now: number): Promise<void> {
    await db.analyticsEvent.create({
      data: { eventType: ANON_QUOTA_EVENT, data: { v: visitor, ip }, createdAt: new Date(now) },
    });
    // Opportunistic cleanup of rows older than two days (~1% of writes).
    if (Math.random() < 0.01) {
      void db.analyticsEvent
        .deleteMany({ where: { eventType: ANON_QUOTA_EVENT, createdAt: { lt: new Date(now - 2 * DAY) } } })
        .catch(() => {});
    }
  }
}

// ─── Limiter ─────────────────────────────────────────────────────────────────

export type AnonLimitReason =
  | 'visitor_hour'
  | 'visitor_day'
  | 'ip_10min'
  | 'ip_day'
  | 'ip_new_identities'
  | 'global_day';

export type AnonLimitDecision =
  | { allowed: true }
  | { allowed: false; reason: AnonLimitReason; retryAfterSeconds: number };

function maxCounts(a: QuotaCounts, b: QuotaCounts): QuotaCounts {
  return {
    visitorHour: Math.max(a.visitorHour, b.visitorHour),
    visitorDay: Math.max(a.visitorDay, b.visitorDay),
    ip10Min: Math.max(a.ip10Min, b.ip10Min),
    ipDay: Math.max(a.ipDay, b.ipDay),
    ipIdentitiesHour: Math.max(a.ipIdentitiesHour, b.ipIdentitiesHour),
    visitorSeenForIpHour: a.visitorSeenForIpHour || b.visitorSeenForIpHour,
    globalDay: Math.max(a.globalDay, b.globalDay),
  };
}

/** Pure decision from counts + config. Exported for tests. */
export function decide(c: QuotaCounts, cfg: AnonChatLimitConfig): AnonLimitDecision {
  if (c.globalDay >= cfg.globalPerDay) return { allowed: false, reason: 'global_day', retryAfterSeconds: 3600 };
  if (c.ip10Min >= cfg.ipPer10Min) return { allowed: false, reason: 'ip_10min', retryAfterSeconds: 600 };
  if (c.ipDay >= cfg.ipPerDay) return { allowed: false, reason: 'ip_day', retryAfterSeconds: 3600 };
  if (!c.visitorSeenForIpHour && c.ipIdentitiesHour >= cfg.ipNewIdentitiesPerHour) {
    return { allowed: false, reason: 'ip_new_identities', retryAfterSeconds: 3600 };
  }
  if (c.visitorHour >= cfg.visitorPerHour) return { allowed: false, reason: 'visitor_hour', retryAfterSeconds: 3600 };
  if (c.visitorDay >= cfg.visitorPerDay) return { allowed: false, reason: 'visitor_day', retryAfterSeconds: 3600 };
  return { allowed: true };
}

export class AnonChatLimiter {
  constructor(
    private readonly memory: AnonQuotaStore = new MemoryAnonQuotaStore(),
    private readonly persistent: AnonQuotaStore | null = new PrismaAnonQuotaStore(),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Check every window and, if allowed, count this message.
   * `visitorId` is whatever identifies the anonymous visitor (client userId,
   * sessionId, or the IP when neither is supplied).
   */
  async checkAndConsume(params: { visitorId: string | undefined; ip: string }): Promise<AnonLimitDecision> {
    const cfg = getAnonChatLimitConfig();
    if (!cfg.enabled) return { allowed: true };

    const ip = hashKey('ip', normalizeIpForLimit(params.ip));
    const visitor = hashKey('v', params.visitorId?.trim() || `ip:${params.ip}`);
    const t = this.now();

    let counts = await this.memory.counts(visitor, ip, t);
    if (this.persistent) {
      try {
        counts = maxCounts(counts, await this.persistent.counts(visitor, ip, t));
      } catch (err) {
        log.warn('Anonymous quota store unavailable — using in-memory counts', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const decision = decide(counts, cfg);
    if (!decision.allowed) {
      log.warn('Anonymous chat limited', { reason: decision.reason });
      return decision;
    }

    await this.memory.record(visitor, ip, t);
    if (this.persistent) {
      try {
        await this.persistent.record(visitor, ip, t);
      } catch {
        /* in-memory record still applies */
      }
    }
    return decision;
  }
}

let defaultLimiter: AnonChatLimiter | null = null;
export function getAnonChatLimiter(): AnonChatLimiter {
  if (!defaultLimiter) {
    // Unit tests never talk to a real database; everywhere else counts are shared via Postgres.
    const persistent = process.env.NODE_ENV === 'test' ? null : new PrismaAnonQuotaStore();
    defaultLimiter = new AnonChatLimiter(new MemoryAnonQuotaStore(), persistent);
  }
  return defaultLimiter;
}

// ─── Friendly message ────────────────────────────────────────────────────────

const MESSAGES = {
  visitor: {
    en: "You've sent a lot of messages in a short time. Please take a short break and try again later — or sign in to keep chatting with Sandra.",
    fr: "Vous avez envoyé beaucoup de messages en peu de temps. Faites une petite pause et réessayez plus tard — ou connectez-vous pour continuer à discuter avec Sandra.",
    ht: "Ou voye anpil mesaj nan yon ti tan. Tanpri pran yon ti poz epi eseye ankò pita — oswa konekte pou w kontinye pale ak Sandra.",
  },
  busy: {
    en: "Sandra is getting a lot of visitors right now. Please try again a little later, or sign in to keep chatting.",
    fr: "Sandra reçoit beaucoup de visiteurs en ce moment. Merci de réessayer un peu plus tard, ou connectez-vous pour continuer.",
    ht: "Sandra gen anpil vizitè kounye a. Tanpri eseye ankò yon ti kras pita, oswa konekte pou w kontinye.",
  },
} as const;

export type LimitLanguage = 'en' | 'fr' | 'ht';

export function anonLimitMessages(reason: AnonLimitReason): Record<LimitLanguage, string> {
  return reason === 'global_day' ? { ...MESSAGES.busy } : { ...MESSAGES.visitor };
}

/** Build the 429 JSON response for a limited anonymous request. */
export function anonLimitResponse(
  decision: Extract<AnonLimitDecision, { allowed: false }>,
  language: string | undefined,
  requestId?: string,
): Response {
  const messages = anonLimitMessages(decision.reason);
  const lang: LimitLanguage = language === 'fr' || language === 'ht' ? language : 'en';
  return new Response(
    JSON.stringify({
      success: false,
      error: {
        code: 'ANON_RATE_LIMITED',
        message: messages[lang],
        details: { reason: decision.reason, messages, retryAfterSeconds: decision.retryAfterSeconds },
      },
      meta: requestId ? { requestId } : undefined,
    }),
    {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Retry-After': String(decision.retryAfterSeconds),
      },
    },
  );
}

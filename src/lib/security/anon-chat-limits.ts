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
 *   - per anonymous visitor (signed visitor cookie ?? IP): N/hour, N/day
 *   - per IP (IPv6 grouped by /64):                       N/10 min, N/day
 *   - new anonymous identities per IP:                    N/hour
 *   - global anonymous replies (cost backstop):           N/day
 *
 * Storage: counts live in Postgres (AnalyticsEvent rows with
 * eventType='anon_chat_quota', IP and visitor stored as salted hashes) so the
 * limits hold across serverless instances. Reservations are atomic (see
 * AnonChatLimiter.checkAndConsume). An in-memory copy is kept too, and if
 * the database is unreachable the in-memory counts still apply.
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

/** Result of an atomic reserve: the decision, plus a way to give the slot back. */
export interface QuotaReservation {
  decision: AnonLimitDecision;
  /** Undo a successful reservation (no-op when the reservation was rejected). */
  release(): Promise<void>;
}

/**
 * A quota store reserves atomically: counting, deciding and recording happen
 * as one step, so parallel requests can never all see "one slot left" and all
 * take it (the old check-then-record race).
 */
export interface AnonQuotaStore {
  reserve(visitor: string, ip: string, now: number, cfg: AnonChatLimitConfig): Promise<QuotaReservation>;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TEN_MIN = 10 * 60 * 1000;

const NOOP_RELEASE = async () => {};

/** In-memory store (per instance). */
export class MemoryAnonQuotaStore implements AnonQuotaStore {
  private events: Array<{ v: string; ip: string; t: number }> = [];

  private prune(now: number) {
    if (this.events.length && this.events[0]!.t <= now - DAY) {
      this.events = this.events.filter((e) => e.t > now - DAY);
    }
  }

  counts(visitor: string, ip: string, now: number): QuotaCounts {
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

  /**
   * Synchronous count → decide → record. JavaScript runs this without
   * yielding, so concurrent requests on one instance are serialized.
   */
  reserveSync(visitor: string, ip: string, now: number, cfg: AnonChatLimitConfig): QuotaReservation {
    const decision = decide(this.counts(visitor, ip, now), cfg);
    if (!decision.allowed) return { decision, release: NOOP_RELEASE };
    const event = { v: visitor, ip, t: now };
    this.events.push(event);
    return {
      decision,
      release: async () => {
        const i = this.events.indexOf(event);
        if (i !== -1) this.events.splice(i, 1);
      },
    };
  }

  reserve(visitor: string, ip: string, now: number, cfg: AnonChatLimitConfig): Promise<QuotaReservation> {
    return Promise.resolve(this.reserveSync(visitor, ip, now, cfg));
  }

  clear() {
    this.events = [];
  }
}

type QueryClient = Pick<typeof db, '$queryRaw' | 'analyticsEvent'>;

async function lockKey(tx: QueryClient, key: string): Promise<void> {
  // pg_advisory_xact_lock returns void, which Prisma cannot deserialize, so
  // wrap it in a sub-select. The lock is released at COMMIT / ROLLBACK.
  await tx.$queryRaw`SELECT COUNT(*)::int AS n FROM (SELECT pg_advisory_xact_lock(hashtext(${key}))) AS l`;
}

async function countPersistent(
  tx: QueryClient,
  visitor: string,
  ip: string,
  now: number,
  excludeId: string,
): Promise<QuotaCounts> {
  const day = new Date(now - DAY);
  const hour = new Date(now - HOUR);
  const tenMin = new Date(now - TEN_MIN);
  const rows = await tx.$queryRaw<Array<Record<string, bigint | number | boolean | null>>>`
    SELECT
      COUNT(*) FILTER (WHERE data->>'v' = ${visitor} AND "createdAt" > ${hour}) AS "visitorHour",
      COUNT(*) FILTER (WHERE data->>'v' = ${visitor}) AS "visitorDay",
      COUNT(*) FILTER (WHERE data->>'ip' = ${ip} AND "createdAt" > ${tenMin}) AS "ip10Min",
      COUNT(*) FILTER (WHERE data->>'ip' = ${ip}) AS "ipDay",
      COUNT(DISTINCT data->>'v') FILTER (WHERE data->>'ip' = ${ip} AND "createdAt" > ${hour}) AS "ipIdentitiesHour",
      COALESCE(BOOL_OR(data->>'ip' = ${ip} AND data->>'v' = ${visitor} AND "createdAt" > ${hour}), false) AS "visitorSeenForIpHour",
      COUNT(*) AS "globalDay"
    FROM "AnalyticsEvent"
    WHERE "eventType" = ${ANON_QUOTA_EVENT} AND "createdAt" > ${day} AND id <> ${excludeId}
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

/**
 * Postgres store backed by AnalyticsEvent rows (no schema change needed).
 *
 * Atomic reserve: inside one transaction, take advisory locks on the IP key
 * and then the global key (always in that order, so no deadlock), insert this
 * message's usage row FIRST, then count everything else in the windows. If
 * that is over a limit the row is deleted and the request rejected. Any other
 * instance reserving for the same IP — or any anonymous request at all, via
 * the global lock — waits for our COMMIT and then sees our row.
 */
export class PrismaAnonQuotaStore implements AnonQuotaStore {
  async reserve(visitor: string, ip: string, now: number, cfg: AnonChatLimitConfig): Promise<QuotaReservation> {
    const result = await db.$transaction(
      async (tx) => {
        await lockKey(tx, `anon_quota:ip:${ip}`);
        await lockKey(tx, 'anon_quota:global');
        const row = await tx.analyticsEvent.create({
          data: { eventType: ANON_QUOTA_EVENT, data: { v: visitor, ip }, createdAt: new Date(now) },
          select: { id: true },
        });
        const counts = await countPersistent(tx, visitor, ip, now, row.id);
        const decision = decide(counts, cfg);
        if (!decision.allowed) {
          await tx.analyticsEvent.delete({ where: { id: row.id } });
          return { decision, id: null as string | null };
        }
        return { decision, id: row.id as string | null };
      },
      { maxWait: 5_000, timeout: 10_000 },
    );

    // Opportunistic cleanup of rows older than two days (~1% of writes).
    if (result.id && Math.random() < 0.01) {
      void db.analyticsEvent
        .deleteMany({ where: { eventType: ANON_QUOTA_EVENT, createdAt: { lt: new Date(now - 2 * DAY) } } })
        .catch(() => {});
    }

    const id = result.id;
    return {
      decision: result.decision,
      release: id
        ? async () => {
            await db.analyticsEvent.delete({ where: { id } }).catch(() => {});
          }
        : NOOP_RELEASE,
    };
  }
}

// ─── Limiter ─────────────────────────────────────────────────────────────────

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
    private readonly memory: MemoryAnonQuotaStore = new MemoryAnonQuotaStore(),
    private readonly persistent: AnonQuotaStore | null = new PrismaAnonQuotaStore(),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Check every window and, if allowed, count this message — atomically.
   *
   * 1. The in-memory reservation is taken synchronously, before the first
   *    await, so parallel requests on this instance can't overshoot.
   * 2. The Postgres reservation is atomic across instances (advisory locks).
   *    If it rejects, the in-memory slot is given back. If the database is
   *    unreachable, the in-memory reservation alone applies.
   *
   * `visitorId` identifies the anonymous visitor (the signed visitor cookie;
   * the IP when there is none).
   */
  async checkAndConsume(params: { visitorId: string | undefined; ip: string }): Promise<AnonLimitDecision> {
    const cfg = getAnonChatLimitConfig();
    if (!cfg.enabled) return { allowed: true };

    const ip = hashKey('ip', normalizeIpForLimit(params.ip));
    const visitor = hashKey('v', params.visitorId?.trim() || `ip:${params.ip}`);
    const t = this.now();

    // No await above this line: the memory reservation is atomic per instance.
    const local = this.memory.reserveSync(visitor, ip, t, cfg);
    if (!local.decision.allowed) {
      log.warn('Anonymous chat limited', { reason: local.decision.reason });
      return local.decision;
    }

    if (this.persistent) {
      try {
        const shared = await this.persistent.reserve(visitor, ip, t, cfg);
        if (!shared.decision.allowed) {
          await local.release();
          log.warn('Anonymous chat limited', { reason: shared.decision.reason });
          return shared.decision;
        }
      } catch (err) {
        log.warn('Anonymous quota store unavailable — using in-memory counts', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return local.decision;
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

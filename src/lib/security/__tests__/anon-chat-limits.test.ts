import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/db', () => ({ db: {} }));

import {
  AnonChatLimiter,
  MemoryAnonQuotaStore,
  anonLimitResponse,
  decide,
  getAnonChatLimitConfig,
  getClientIp,
  normalizeIpForLimit,
  type AnonQuotaStore,
} from '../anon-chat-limits';

const ENV_KEYS = [
  'ANON_CHAT_LIMITS_ENABLED',
  'ANON_CHAT_MAX_PER_HOUR',
  'ANON_CHAT_MAX_PER_DAY',
  'ANON_CHAT_IP_MAX_PER_10MIN',
  'ANON_CHAT_IP_MAX_PER_DAY',
  'ANON_CHAT_IP_NEW_IDENTITIES_PER_HOUR',
  'ANON_CHAT_GLOBAL_MAX_PER_DAY',
];

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function makeLimiter(start = 1_700_000_000_000) {
  let now = start;
  const limiter = new AnonChatLimiter(new MemoryAnonQuotaStore(), null, () => now);
  return { limiter, advance: (ms: number) => (now += ms) };
}

async function send(limiter: AnonChatLimiter, n: number, visitorId: string | undefined, ip: string) {
  const results = [];
  for (let i = 0; i < n; i++) results.push(await limiter.checkAndConsume({ visitorId, ip }));
  return results;
}

describe('config', () => {
  it('has the documented defaults', () => {
    expect(getAnonChatLimitConfig()).toEqual({
      enabled: true,
      visitorPerHour: 20,
      visitorPerDay: 60,
      ipPer10Min: 30,
      ipPerDay: 100,
      ipNewIdentitiesPerHour: 10,
      globalPerDay: 2000,
    });
  });

  it('reads overrides from env and ignores junk', () => {
    process.env.ANON_CHAT_MAX_PER_HOUR = '5';
    process.env.ANON_CHAT_GLOBAL_MAX_PER_DAY = 'abc';
    const cfg = getAnonChatLimitConfig();
    expect(cfg.visitorPerHour).toBe(5);
    expect(cfg.globalPerDay).toBe(2000);
  });
});

describe('AnonChatLimiter', () => {
  it('allows 20 messages per visitor per hour, then blocks; resets after an hour', async () => {
    const { limiter, advance } = makeLimiter();
    const ok = await send(limiter, 20, 'session-a', '203.0.113.9');
    expect(ok.every((r) => r.allowed)).toBe(true);
    const blocked = await limiter.checkAndConsume({ visitorId: 'session-a', ip: '203.0.113.9' });
    expect(blocked).toMatchObject({ allowed: false, reason: 'visitor_hour' });
    advance(60 * 60 * 1000 + 1);
    expect((await limiter.checkAndConsume({ visitorId: 'session-a', ip: '203.0.113.9' })).allowed).toBe(true);
  });

  it('caps a visitor at 60 per day even when spread out', async () => {
    process.env.ANON_CHAT_IP_MAX_PER_DAY = '1000';
    const { limiter, advance } = makeLimiter();
    for (let hour = 0; hour < 3; hour++) {
      const r = await send(limiter, 20, 'v', '198.51.100.1');
      expect(r.every((x) => x.allowed)).toBe(true);
      advance(60 * 60 * 1000 + 1);
    }
    expect(await limiter.checkAndConsume({ visitorId: 'v', ip: '198.51.100.1' })).toMatchObject({
      allowed: false,
      reason: 'visitor_day',
    });
  });

  it('caps an IP at 30 messages per 10 minutes across visitors', async () => {
    process.env.ANON_CHAT_IP_NEW_IDENTITIES_PER_HOUR = '1000';
    const { limiter } = makeLimiter();
    for (let i = 0; i < 30; i++) {
      expect((await limiter.checkAndConsume({ visitorId: `s-${i}`, ip: '192.0.2.50' })).allowed).toBe(true);
    }
    expect(await limiter.checkAndConsume({ visitorId: 's-new', ip: '192.0.2.50' })).toMatchObject({
      allowed: false,
      reason: 'ip_10min',
    });
    // Another IP is unaffected
    expect((await limiter.checkAndConsume({ visitorId: 's-new', ip: '192.0.2.51' })).allowed).toBe(true);
  });

  it('caps an IP at 100 messages per day', async () => {
    process.env.ANON_CHAT_IP_NEW_IDENTITIES_PER_HOUR = '1000';
    process.env.ANON_CHAT_MAX_PER_HOUR = '1000';
    process.env.ANON_CHAT_MAX_PER_DAY = '1000';
    const { limiter, advance } = makeLimiter();
    let allowed = 0;
    for (let i = 0; i < 200; i++) {
      if ((await limiter.checkAndConsume({ visitorId: 'v', ip: '192.0.2.77' })).allowed) allowed++;
      advance(11 * 60 * 1000 / 30); // stay under the 10-minute cap
    }
    expect(allowed).toBe(100);
  });

  it('caps new anonymous identities per IP at 10/hour (the one-message-per-session probe)', async () => {
    const { limiter } = makeLimiter();
    const results = [];
    for (let i = 0; i < 15; i++) {
      results.push(await limiter.checkAndConsume({ visitorId: `probe-session-${i}`, ip: '45.0.0.1' }));
    }
    expect(results.slice(0, 10).every((r) => r.allowed)).toBe(true);
    expect(results.slice(10).every((r) => !r.allowed && r.reason === 'ip_new_identities')).toBe(true);
    // An identity already seen from this IP may keep chatting
    expect((await limiter.checkAndConsume({ visitorId: 'probe-session-3', ip: '45.0.0.1' })).allowed).toBe(true);
  });

  it('groups IPv6 clients by /64', async () => {
    process.env.ANON_CHAT_IP_MAX_PER_10MIN = '3';
    process.env.ANON_CHAT_IP_NEW_IDENTITIES_PER_HOUR = '1000';
    const { limiter } = makeLimiter();
    await send(limiter, 1, 'a', '2001:470:1:2::1');
    await send(limiter, 1, 'b', '2001:470:1:2::2');
    await send(limiter, 1, 'c', '2001:470:1:2:ffff::9');
    expect((await limiter.checkAndConsume({ visitorId: 'd', ip: '2001:470:1:2::abcd' })).allowed).toBe(false);
  });

  it('enforces the global daily ceiling', async () => {
    process.env.ANON_CHAT_GLOBAL_MAX_PER_DAY = '5';
    const { limiter } = makeLimiter();
    for (let i = 0; i < 5; i++) {
      expect((await limiter.checkAndConsume({ visitorId: `v${i}`, ip: `203.0.113.${i}` })).allowed).toBe(true);
    }
    expect(await limiter.checkAndConsume({ visitorId: 'fresh', ip: '203.0.113.200' })).toMatchObject({
      allowed: false,
      reason: 'global_day',
    });
  });

  it('can be disabled via env', async () => {
    process.env.ANON_CHAT_LIMITS_ENABLED = 'false';
    process.env.ANON_CHAT_MAX_PER_HOUR = '1';
    const { limiter } = makeLimiter();
    const r = await send(limiter, 5, 'v', '1.2.3.4');
    expect(r.every((x) => x.allowed)).toBe(true);
  });

  it('falls back to in-memory counts when the persistent store fails', async () => {
    process.env.ANON_CHAT_MAX_PER_HOUR = '2';
    const failing: AnonQuotaStore = {
      counts: async () => {
        throw new Error('db down');
      },
      record: async () => {
        throw new Error('db down');
      },
    };
    const limiter = new AnonChatLimiter(new MemoryAnonQuotaStore(), failing);
    const r = await send(limiter, 3, 'v', '1.2.3.4');
    expect(r.map((x) => x.allowed)).toEqual([true, true, false]);
  });

  it('uses the higher of persistent and in-memory counts (cross-instance)', async () => {
    process.env.ANON_CHAT_MAX_PER_HOUR = '20';
    const persistent: AnonQuotaStore = {
      counts: async () => ({
        visitorHour: 20,
        visitorDay: 20,
        ip10Min: 0,
        ipDay: 0,
        ipIdentitiesHour: 1,
        visitorSeenForIpHour: true,
        globalDay: 20,
      }),
      record: async () => {},
    };
    const limiter = new AnonChatLimiter(new MemoryAnonQuotaStore(), persistent);
    expect(await limiter.checkAndConsume({ visitorId: 'v', ip: '1.2.3.4' })).toMatchObject({ allowed: false, reason: 'visitor_hour' });
  });

  it('does not count rejected messages', async () => {
    process.env.ANON_CHAT_MAX_PER_HOUR = '1';
    const { limiter, advance } = makeLimiter();
    await send(limiter, 10, 'v', '1.2.3.4'); // 1 allowed, 9 rejected
    advance(60 * 60 * 1000 + 1);
    expect((await limiter.checkAndConsume({ visitorId: 'v', ip: '1.2.3.4' })).allowed).toBe(true);
  });
});

describe('decide', () => {
  it('lets a known identity through even when the IP identity cap is reached', () => {
    const cfg = getAnonChatLimitConfig();
    const base = { visitorHour: 0, visitorDay: 0, ip10Min: 0, ipDay: 0, ipIdentitiesHour: 10, globalDay: 0 };
    expect(decide({ ...base, visitorSeenForIpHour: true }, cfg).allowed).toBe(true);
    expect(decide({ ...base, visitorSeenForIpHour: false }, cfg).allowed).toBe(false);
  });
});

describe('helpers', () => {
  it('normalizes IPv6 to /64 and unwraps IPv4-mapped', () => {
    expect(normalizeIpForLimit('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(normalizeIpForLimit('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(normalizeIpForLimit('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeIpForLimit('1.2.3.4')).toBe('1.2.3.4');
  });

  it('prefers platform IP headers', () => {
    const req = new Request('http://x', {
      headers: { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', 'x-real-ip': '5.5.5.5' },
    });
    expect(getClientIp(req)).toBe('5.5.5.5');
    expect(getClientIp(new Request('http://x', { headers: { 'x-forwarded-for': '6.6.6.6, 7.7.7.7' } }))).toBe('6.6.6.6');
  });

  it('builds a 429 with en/fr/ht messages', async () => {
    const res = anonLimitResponse({ allowed: false, reason: 'visitor_hour', retryAfterSeconds: 3600 }, 'ht', 'req-1');
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('3600');
    const body = (await res.json()) as { error: { code: string; message: string; details: { messages: Record<string, string> } } };
    expect(body.error.code).toBe('ANON_RATE_LIMITED');
    expect(body.error.message).toMatch(/Tanpri/);
    expect(Object.keys(body.error.details.messages).sort()).toEqual(['en', 'fr', 'ht']);
    const fr = (await anonLimitResponse({ allowed: false, reason: 'global_day', retryAfterSeconds: 3600 }, 'fr').json()) as {
      error: { message: string };
    };
    expect(fr.error.message).toMatch(/visiteurs/);
  });
});

/**
 * Identity + session ownership on the web chat routes (/api/chat, /api/chat/stream):
 *   - an anonymous caller can't act as another user by sending their userId
 *   - nobody can attach to a session owned by someone else
 *   - channel session ids (whatsapp:/instagram:…) are refused on web routes
 *   - anonymous callers can't relabel the channel on the stream route
 *   - "chat anonymously, then sign in" keeps the conversation
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
beforeAll(async () => {
  await import('../chat/route');
  await import('../chat/stream/route');
});

type Row = { id: string; userId: string | null; language: string; metadata: unknown; channel: string };

const h = vi.hoisted(() => {
  const sessions = new Map<string, Row>();
  return {
    sessions,
    runSandraAgent: vi.fn(),
    runSandraAgentStream: vi.fn(),
    authenticateRequest: vi.fn(),
    checkAndConsume: vi.fn(),
    getSession: vi.fn(async (id: string) => sessions.get(id) ?? null),
    createSession: vi.fn(async (p: { id: string; userId?: string; language?: string; metadata?: unknown; channel?: string }) => {
      if (sessions.has(p.id)) throw new Error('unique violation');
      const row: Row = { id: p.id, userId: p.userId ?? null, language: p.language ?? 'en', metadata: p.metadata ?? null, channel: p.channel ?? 'web' };
      sessions.set(p.id, row);
      return row;
    }),
    updateSession: vi.fn(async (id: string, u: Partial<Row>) => {
      const row = { ...sessions.get(id)!, ...u };
      sessions.set(id, row);
      return row;
    }),
    resolveUserByExternalId: vi.fn(async (_db: unknown, input: { externalId: string }) => ({ id: `guest-${input.externalId}`, language: null })),
    getUserByExternalId: vi.fn(async (_db: unknown, externalId: string) =>
      externalId.startsWith('anon:') ? { id: `guest-${externalId}` } : null,
    ),
    getUserById: vi.fn(async () => null),
    promote: vi.fn(async () => {}),
  };
});

vi.mock('@/lib/agents', () => ({ runSandraAgent: h.runSandraAgent, runSandraAgentStream: h.runSandraAgentStream }));
vi.mock('@/lib/agents/follow-ups', () => ({ generateFollowUps: () => [] }));
vi.mock('@/lib/config', () => ({
  env: { OPENAI_API_KEY: 'sk-test-validkeyfortesting', OPENAI_MODEL: 'gpt-4o' },
  APP_NAME: 'Sandra',
}));
vi.mock('@/lib/utils/rate-limit', () => ({
  checkSlidingWindowRateLimit: () => ({ allowed: true, remaining: 10, retryAfterMs: 0, resetAt: 0 }),
}));
vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth')>();
  return { ...actual, authenticateRequest: h.authenticateRequest };
});
vi.mock('@/lib/security/anon-chat-limits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/security/anon-chat-limits')>();
  return { ...actual, getAnonChatLimiter: () => ({ checkAndConsume: h.checkAndConsume }) };
});
vi.mock('@/lib/memory/session-store', () => ({
  getPrismaSessionStore: () => ({ getSession: h.getSession, createSession: h.createSession, updateSession: h.updateSession }),
}));
vi.mock('@/lib/memory/session-insights', () => ({ promoteSessionInsightsToUserMemory: h.promote }));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    resolveUserByExternalId: h.resolveUserByExternalId,
    getUserByExternalId: h.getUserByExternalId,
    getUserById: h.getUserById,
  };
});

import { issueAnonVisitor } from '@/lib/security/anon-identity';

const VICTIM_ID = 'cmvictimuser000000000001'; // looks like a real cuid
const VICTIM_SESSION = '9b2f6c1e-1111-4a5b-8c9d-0123456789ab';

function visitor() {
  const v = issueAnonVisitor(new Request('http://localhost/'));
  return { cookie: v.setCookie!.split(';')[0]!, visitorId: v.visitorId, guestUserId: `guest-${v.visitorId}` };
}

function req(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.9', ...headers },
    body: JSON.stringify(body),
  });
}

async function drain(res: Response) {
  if (res.body) await res.text();
}

beforeEach(() => {
  vi.clearAllMocks();
  h.sessions.clear();
  h.sessions.set(VICTIM_SESSION, { id: VICTIM_SESSION, userId: VICTIM_ID, language: 'en', metadata: null, channel: 'web' });
  h.checkAndConsume.mockResolvedValue({ allowed: true });
  h.authenticateRequest.mockResolvedValue({ authenticated: false, error: 'none' });
  h.runSandraAgent.mockResolvedValue({
    response: 'hi',
    language: 'en',
    toolsUsed: [],
    retrievalUsed: false,
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });
  h.runSandraAgentStream.mockImplementation(async function* (input: { sessionId: string }) {
    yield { type: 'done', data: { sessionId: input.sessionId, response: 'hi', toolsUsed: [], retrievalUsed: false, suggestedFollowUps: [] } };
  });
});

describe('impersonation: body userId is ignored for anonymous callers', () => {
  it('/api/chat — a victim userId in the body does not reach the agent or the user lookup', async () => {
    const me = visitor();
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'what do you remember about me?', userId: VICTIM_ID }, { Cookie: me.cookie }));
    expect(res.status).toBe(200);
    const agentInput = h.runSandraAgent.mock.calls[0]![0];
    expect(agentInput.userId).toBe(me.guestUserId);
    expect(agentInput.userId).not.toBe(VICTIM_ID);
    expect(agentInput.userRole).toBe('guest');
    expect(h.getUserById).not.toHaveBeenCalledWith(expect.anything(), VICTIM_ID);
    for (const call of h.resolveUserByExternalId.mock.calls) {
      expect(call[1].externalId).toBe(me.visitorId);
    }
  });

  it('/api/chat/stream — a channel identity in the body (whatsapp:+509…) is ignored too', async () => {
    const me = visitor();
    const { POST } = await import('../chat/stream/route');
    const res = await POST(req('/api/chat/stream', { message: 'hi', userId: 'whatsapp:+50937000000' }, { Cookie: me.cookie }));
    await drain(res);
    expect(h.runSandraAgentStream.mock.calls[0]![0].userId).toBe(me.guestUserId);
    expect(h.resolveUserByExternalId).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ externalId: 'whatsapp:+50937000000' }));
  });

  it('a forged visitor cookie is not accepted — the caller gets a brand-new identity', async () => {
    const forged = `sandra_anon=${'A'.repeat(24)}.not-a-valid-signature`;
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'hi' }, { Cookie: forged }));
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toMatch(/^sandra_anon=/);
    expect(h.runSandraAgent.mock.calls[0]![0].userId).not.toBe(`guest-anon:${'A'.repeat(24)}`);
  });

  it('signed-in callers are their account only — body userId ignored', async () => {
    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'user-me', role: 'student', scopes: ['knowledge:read'] },
    });
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'hi', userId: VICTIM_ID }, { Authorization: 'Bearer jwt' }));
    expect(res.status).toBe(200);
    expect(h.runSandraAgent.mock.calls[0]![0].userId).toBe('user-me');
  });
});

describe('session ownership', () => {
  it('/api/chat — an anonymous caller asking for a foreign session gets a NEW session; the foreign one is untouched', async () => {
    const me = visitor();
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'continue', sessionId: VICTIM_SESSION }, { Cookie: me.cookie }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { sessionId: string } };
    expect(body.data.sessionId).not.toBe(VICTIM_SESSION);
    expect(h.runSandraAgent.mock.calls[0]![0].sessionId).toBe(body.data.sessionId);
    expect(h.sessions.get(VICTIM_SESSION)!.userId).toBe(VICTIM_ID);
    expect(h.updateSession).not.toHaveBeenCalledWith(VICTIM_SESSION, expect.anything());
    expect(h.sessions.get(body.data.sessionId)!.userId).toBe(me.guestUserId);
  });

  it('/api/chat/stream — a signed-in user cannot attach to another user\'s session', async () => {
    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'user-other', role: 'student', scopes: ['knowledge:read'] },
    });
    const { POST } = await import('../chat/stream/route');
    const res = await POST(req('/api/chat/stream', { message: 'hi', sessionId: VICTIM_SESSION }, { Authorization: 'Bearer jwt' }));
    await drain(res);
    const used = h.runSandraAgentStream.mock.calls[0]![0].sessionId;
    expect(used).not.toBe(VICTIM_SESSION);
    expect(h.sessions.get(VICTIM_SESSION)!.userId).toBe(VICTIM_ID);
  });

  it('the owner keeps using their own session', async () => {
    const me = visitor();
    const mine = '0d5a4c2e-2222-4b1a-9c3d-abcdefabcdef';
    h.sessions.set(mine, { id: mine, userId: me.guestUserId, language: 'en', metadata: null, channel: 'web' });
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'again', sessionId: mine }, { Cookie: me.cookie }));
    const body = (await res.json()) as { data: { sessionId: string } };
    expect(body.data.sessionId).toBe(mine);
  });

  it('another anonymous visitor cannot use that session', async () => {
    const owner = visitor();
    const intruder = visitor();
    const theirs = '0d5a4c2e-3333-4b1a-9c3d-abcdefabcdef';
    h.sessions.set(theirs, { id: theirs, userId: owner.guestUserId, language: 'en', metadata: null, channel: 'web' });
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'hi', sessionId: theirs }, { Cookie: intruder.cookie }));
    const body = (await res.json()) as { data: { sessionId: string } };
    expect(body.data.sessionId).not.toBe(theirs);
    expect(h.sessions.get(theirs)!.userId).toBe(owner.guestUserId);
  });

  it('a signed-in user keeps the session they started anonymously in the same browser', async () => {
    const me = visitor();
    const started = '0d5a4c2e-4444-4b1a-9c3d-abcdefabcdef';
    h.sessions.set(started, { id: started, userId: me.guestUserId, language: 'en', metadata: null, channel: 'web' });
    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'user-me', role: 'student', scopes: ['knowledge:read'] },
    });
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'signed in now', sessionId: started }, { Cookie: me.cookie, Authorization: 'Bearer jwt' }));
    const body = (await res.json()) as { data: { sessionId: string } };
    expect(body.data.sessionId).toBe(started);
    expect(h.sessions.get(started)!.userId).toBe('user-me');
    expect(h.promote).toHaveBeenCalledWith(started, 'user-me');
  });

  it('API-key sessions are owned by that key only', async () => {
    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'apikey:key-1', role: 'admin', scopes: ['knowledge:read'], tenantId: 't1' },
    });
    const { POST } = await import('../chat/stream/route');
    const first = await POST(req('/api/chat/stream', { message: 'hi', sessionId: 's1' }, { Authorization: 'Bearer sk_live_1' }));
    await drain(first);
    expect(h.runSandraAgentStream.mock.calls[0]![0].sessionId).toBe('s1');
    expect(h.sessions.get('s1')).toMatchObject({ userId: null, metadata: { owner: 'apikey:key-1' } });

    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'apikey:key-2', role: 'admin', scopes: ['knowledge:read'], tenantId: 't2' },
    });
    const second = await POST(req('/api/chat/stream', { message: 'hi', sessionId: 's1' }, { Authorization: 'Bearer sk_live_2' }));
    await drain(second);
    expect(h.runSandraAgentStream.mock.calls[1]![0].sessionId).not.toBe('s1');
  });
});

describe('channel-prefixed session ids are refused on web routes', () => {
  it.each(['whatsapp:+50937000000', 'instagram:1784140000000', 'email:someone@example.com', 'voice:abc'])(
    '/api/chat/stream refuses %s with 403 and never runs the agent',
    async (sessionId) => {
      const me = visitor();
      const { POST } = await import('../chat/stream/route');
      const res = await POST(req('/api/chat/stream', { message: 'hi', sessionId }, { Cookie: me.cookie }));
      expect(res.status).toBe(403);
      expect(h.runSandraAgentStream).not.toHaveBeenCalled();
      expect(h.getSession).not.toHaveBeenCalledWith(sessionId);
    },
  );

  it('signed-in callers are refused too', async () => {
    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'user-me', role: 'student', scopes: ['knowledge:read'] },
    });
    const { POST } = await import('../chat/stream/route');
    const res = await POST(req('/api/chat/stream', { message: 'hi', sessionId: 'whatsapp:+50937000000' }, { Authorization: 'Bearer jwt' }));
    expect(res.status).toBe(403);
  });

  it('/api/chat refuses them (non-UUID) without running the agent', async () => {
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'hi', sessionId: 'whatsapp:+50937000000' }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(h.runSandraAgent).not.toHaveBeenCalled();
  });
});

describe('channel on the stream route', () => {
  it('is forced to web for anonymous callers', async () => {
    const me = visitor();
    const { POST } = await import('../chat/stream/route');
    const res = await POST(req('/api/chat/stream', { message: 'hi', channel: 'whatsapp' }, { Cookie: me.cookie }));
    await drain(res);
    const input = h.runSandraAgentStream.mock.calls[0]![0];
    expect(input.channel).toBe('web');
    expect(h.sessions.get(input.sessionId)!.channel).toBe('web');
  });

  it('is honoured for authenticated integrations', async () => {
    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'apikey:key-1', role: 'admin', scopes: ['knowledge:read'], tenantId: 't1' },
    });
    const { POST } = await import('../chat/stream/route');
    const res = await POST(req('/api/chat/stream', { message: 'hi', channel: 'whatsapp' }, { Authorization: 'Bearer sk_live_1' }));
    await drain(res);
    expect(h.runSandraAgentStream.mock.calls[0]![0].channel).toBe('whatsapp');
  });
});

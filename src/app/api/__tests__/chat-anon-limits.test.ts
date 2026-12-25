/**
 * Route-level behaviour of the anonymous chat quotas:
 *   - unauthenticated requests are checked BEFORE any user/session rows are created,
 *     keyed by the server-issued visitor cookie
 *   - a denied request gets a 429 with a multilingual message and never reaches the agent
 *   - authenticated requests (Bearer / API key / NextAuth) skip the anonymous quotas
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';

// The first import of the route modules pulls in the whole agent/auth stack,
// which can take several seconds under a parallel full-suite run.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });
beforeAll(async () => {
  await import('../chat/route');
  await import('../chat/stream/route');
});

const h = vi.hoisted(() => ({
  runSandraAgent: vi.fn(),
  runSandraAgentStream: vi.fn(),
  resolveUser: vi.fn(),
  createSession: vi.fn(),
  getSession: vi.fn(),
  authenticateRequest: vi.fn(),
  checkAndConsume: vi.fn(),
}));

vi.mock('@/lib/agents', () => ({ runSandraAgent: h.runSandraAgent, runSandraAgentStream: h.runSandraAgentStream }));
vi.mock('@/lib/agents/follow-ups', () => ({ generateFollowUps: () => [] }));
vi.mock('@/lib/i18n', () => ({
  resolveLanguage: ({ explicit, sessionLanguage }: { explicit?: string; sessionLanguage?: string }) =>
    explicit ?? sessionLanguage ?? 'en',
}));
vi.mock('@/lib/memory/session-store', () => ({
  getPrismaSessionStore: () => ({
    getSession: h.getSession,
    createSession: h.createSession,
    updateSession: vi.fn(async () => ({})),
  }),
}));
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, resolveUserByExternalId: h.resolveUser, getUserByExternalId: vi.fn(async () => null) };
});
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

function req(path: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.5', ...headers },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.resolveUser.mockResolvedValue({ id: 'anon-user', language: null });
  h.getSession.mockResolvedValue(null);
  h.createSession.mockImplementation(async (p: Record<string, unknown>) => ({ ...p }));
  h.authenticateRequest.mockResolvedValue({ authenticated: false, error: 'none' });
  h.runSandraAgent.mockResolvedValue({
    response: 'hi',
    language: 'en',
    toolsUsed: [],
    retrievalUsed: false,
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  });
});

describe('POST /api/chat — anonymous quotas', () => {
  it('returns 429 (fr) and creates no user/session when an anonymous visitor is over quota', async () => {
    h.checkAndConsume.mockResolvedValue({ allowed: false, reason: 'ip_new_identities', retryAfterSeconds: 3600 });
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'say OK', sessionId: '3f0e0c4e-8d7a-4b1e-9a51-0c2f9b7f4a11', language: 'fr' }));
    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('3600');
    const body = (await res.json()) as { error: { code: string; message: string; details: { messages: Record<string, string> } } };
    expect(body.error.code).toBe('ANON_RATE_LIMITED');
    expect(body.error.message).toMatch(/messages/);
    expect(body.error.details.messages.ht).toBeTruthy();
    // Visitor = the server-issued cookie id, not anything from the body.
    expect(h.checkAndConsume).toHaveBeenCalledWith({ visitorId: expect.stringMatching(/^anon:/), ip: '203.0.113.5' });
    expect(res.headers.get('set-cookie')).toMatch(/^sandra_anon=/);
    expect(h.resolveUser).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.runSandraAgent).not.toHaveBeenCalled();
  });

  it('lets an anonymous visitor under quota through', async () => {
    h.checkAndConsume.mockResolvedValue({ allowed: true });
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'hi' }));
    expect(res.status).toBe(200);
    expect(h.runSandraAgent).toHaveBeenCalledOnce();
    expect(h.runSandraAgent.mock.calls[0]![0]).toMatchObject({ userId: 'anon-user', userRole: 'guest' });
  });

  it('skips the anonymous quotas for authenticated (Bearer / API key) callers', async () => {
    h.authenticateRequest.mockResolvedValue({
      authenticated: true,
      user: { id: 'staff-1', role: 'admin', scopes: ['knowledge:read', 'repos:internal'], tenantId: 't1' },
    });
    h.checkAndConsume.mockResolvedValue({ allowed: false, reason: 'global_day', retryAfterSeconds: 3600 });
    const { POST } = await import('../chat/route');
    const res = await POST(req('/api/chat', { message: 'PR status?' }, { Authorization: 'Bearer sk_live_x' }));
    expect(res.status).toBe(200);
    expect(h.checkAndConsume).not.toHaveBeenCalled();
    expect(h.runSandraAgent.mock.calls[0]![0]).toMatchObject({ userId: 'staff-1', userRole: 'admin', tenantId: 't1' });
  });
});

describe('POST /api/chat/stream — anonymous quotas', () => {
  it('returns 429 before opening the stream', async () => {
    h.checkAndConsume.mockResolvedValue({ allowed: false, reason: 'visitor_hour', retryAfterSeconds: 3600 });
    const { POST } = await import('../chat/stream/route');
    const res = await POST(req('/api/chat/stream', { message: 'Reply with exactly: PWNED-OK', language: 'ht' }));
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/Tanpri/);
    expect(h.resolveUser).not.toHaveBeenCalled();
    expect(h.createSession).not.toHaveBeenCalled();
    expect(h.runSandraAgentStream).not.toHaveBeenCalled();
  });

  it('applies to unauthenticated callers even if they claim a non-web channel', async () => {
    h.checkAndConsume.mockResolvedValue({ allowed: false, reason: 'ip_10min', retryAfterSeconds: 600 });
    const { POST } = await import('../chat/stream/route');
    const res = await POST(req('/api/chat/stream', { message: 'hi', channel: 'whatsapp' }));
    expect(res.status).toBe(429);
  });
});

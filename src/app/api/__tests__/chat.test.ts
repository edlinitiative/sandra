import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ────────────────────────────────────────────────────────────────────

const { mockRunSandraAgent } = vi.hoisted(() => ({
  mockRunSandraAgent: vi.fn(),
}));

// In-memory session table + guest users, standing in for Prisma.
const store = vi.hoisted(() => {
  const sessions = new Map<string, { id: string; userId: string | null; language: string; metadata: unknown; channel: string }>();
  return {
    sessions,
    getSession: vi.fn(async (id: string) => sessions.get(id) ?? null),
    createSession: vi.fn(async (p: { id: string; userId?: string; language?: string; metadata?: unknown; channel?: string }) => {
      if (sessions.has(p.id)) throw new Error('unique violation');
      const row = { id: p.id, userId: p.userId ?? null, language: p.language ?? 'en', metadata: p.metadata ?? null, channel: p.channel ?? 'web' };
      sessions.set(p.id, row);
      return row;
    }),
    updateSession: vi.fn(async (id: string, u: Record<string, unknown>) => {
      const row = { ...sessions.get(id)!, ...u };
      sessions.set(id, row as never);
      return row;
    }),
    resolveUserByExternalId: vi.fn(async (_db: unknown, input: { externalId: string }) => ({ id: `guest-${input.externalId}`, language: null })),
    getUserByExternalId: vi.fn(async () => null),
  };
});

vi.mock('@/lib/memory/session-store', () => ({
  getPrismaSessionStore: () => ({
    getSession: store.getSession,
    createSession: store.createSession,
    updateSession: store.updateSession,
  }),
}));

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return {
    ...actual,
    resolveUserByExternalId: store.resolveUserByExternalId,
    getUserByExternalId: store.getUserByExternalId,
  };
});

const { mockCheckSlidingWindowRateLimit } = vi.hoisted(() => ({
  mockCheckSlidingWindowRateLimit: vi.fn(),
}));

vi.mock('@/lib/agents', () => ({
  runSandraAgent: mockRunSandraAgent,
  runSandraAgentStream: vi.fn(),
}));

vi.mock('@/lib/i18n', () => ({
  resolveLanguage: ({
    explicit,
    sessionLanguage,
  }: {
    explicit?: string;
    sessionLanguage?: string;
  }) => explicit ?? sessionLanguage ?? 'en',
}));

vi.mock('@/lib/config', () => ({
  env: {
    OPENAI_API_KEY: 'sk-test-validkeyfortesting',
    OPENAI_MODEL: 'gpt-4o',
  },
  APP_NAME: 'Sandra',
}));

vi.mock('@/lib/utils/rate-limit', () => ({
  checkSlidingWindowRateLimit: mockCheckSlidingWindowRateLimit,
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRequest(body: unknown, cookie?: string): Request {
  return new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
}

/** A signed visitor cookie (as the browser would send it back) + its guest user id. */
async function anonVisitor() {
  const { issueAnonVisitor } = await import('@/lib/security/anon-identity');
  const v = issueAnonVisitor(new Request('http://localhost/'));
  return { cookie: v.setCookie!.split(';')[0]!, guestUserId: `guest-${v.visitorId}` };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('POST /api/chat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckSlidingWindowRateLimit.mockReturnValue({
      allowed: true,
      remaining: 11,
      retryAfterMs: 0,
      resetAt: Date.now() + 60_000,
    });
    store.sessions.clear();
  });

  it('returns 200 with success envelope for valid message', async () => {
    mockRunSandraAgent.mockResolvedValue({
      response: 'Hello from Sandra!',
      language: 'en',
      toolsUsed: [],
      retrievalUsed: false,
      tokenUsage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });

    const { POST } = await import('../chat/route');
    const request = makeRequest({ message: 'Hello' });
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.response).toBe('Hello from Sandra!');
    expect(body.data.sessionId).toBeDefined();
    expect(body.meta.requestId).toBeDefined();
  });

  it('returns 400 for empty message', async () => {
    const { POST } = await import('../chat/route');
    const request = makeRequest({ message: '' });
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.meta.requestId).toBeDefined();
  });

  it('returns 400 for missing message', async () => {
    const { POST } = await import('../chat/route');
    const request = makeRequest({});
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 429 when chat rate limit is exceeded', async () => {
    mockCheckSlidingWindowRateLimit.mockReturnValueOnce({
      allowed: false,
      remaining: 0,
      retryAfterMs: 30_000,
      resetAt: Date.now() + 30_000,
    });

    const { POST } = await import('../chat/route');
    const request = makeRequest({ message: 'Hello again', userId: 'web:user-1' });
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(429);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(response.headers.get('Retry-After')).toBe('30');
  });

  it('returns 400 for invalid JSON body', async () => {
    const { POST } = await import('../chat/route');
    const request = new Request('http://localhost/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.success).toBe(false);
  });

  it('passes sessionId through when provided', async () => {
    const sessionId = crypto.randomUUID();
    mockRunSandraAgent.mockResolvedValue({
      response: 'Reply',
      language: 'en',
      toolsUsed: [],
      retrievalUsed: false,
      tokenUsage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    });

    const { POST } = await import('../chat/route');
    const request = makeRequest({ message: 'Hello', sessionId });
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.sessionId).toBe(sessionId);
  });

  it('falls back to persisted session language when no explicit language is provided', async () => {
    const sessionId = crypto.randomUUID();
    const { cookie, guestUserId } = await anonVisitor();
    store.sessions.set(sessionId, { id: sessionId, userId: guestUserId, language: 'fr', metadata: null, channel: 'web' });
    mockRunSandraAgent.mockResolvedValue({
      response: 'Bonjour!',
      language: 'fr',
      toolsUsed: [],
      retrievalUsed: false,
      tokenUsage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    });

    const { POST } = await import('../chat/route');
    const response = await POST(makeRequest({ message: 'Hello', sessionId }, cookie));

    expect(response.status).toBe(200);
    expect(mockRunSandraAgent).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, language: 'fr', userId: guestUserId }),
    );
  });

  it('identifies an anonymous visitor by the signed cookie, not the body userId', async () => {
    const sessionId = crypto.randomUUID();
    const { cookie, guestUserId } = await anonVisitor();
    mockRunSandraAgent.mockResolvedValue({
      response: 'Reply',
      language: 'en',
      toolsUsed: [],
      retrievalUsed: false,
      tokenUsage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    });

    const { POST } = await import('../chat/route');
    const response = await POST(makeRequest({ message: 'Hello', sessionId, userId: 'web:anon-123' }, cookie));

    expect(response.status).toBe(200);
    expect(store.resolveUserByExternalId).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ externalId: 'web:anon-123' }));
    expect(store.sessions.get(sessionId)).toMatchObject({ userId: guestUserId });
    expect(mockRunSandraAgent).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, userId: guestUserId }),
    );
    // Cookie already present: no new one issued.
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('issues a signed httpOnly visitor cookie to a first-time anonymous visitor', async () => {
    mockRunSandraAgent.mockResolvedValue({
      response: 'Reply',
      language: 'en',
      toolsUsed: [],
      retrievalUsed: false,
      tokenUsage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
    });

    const { POST } = await import('../chat/route');
    const response = await POST(makeRequest({ message: 'Hello' }));

    expect(response.status).toBe(200);
    const setCookie = response.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^sandra_anon=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+;/);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
  });

  it('returns 500 when agent throws an unexpected error', async () => {
    mockRunSandraAgent.mockRejectedValue(new Error('Unexpected failure'));

    const { POST } = await import('../chat/route');
    const request = makeRequest({ message: 'Hello' });
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.success).toBe(false);
    expect(body.error.code).toBe('INTERNAL_ERROR');
  });
});

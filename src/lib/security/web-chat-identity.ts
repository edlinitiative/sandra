/**
 * Who is calling the web chat routes (/api/chat, /api/chat/stream), and
 * which session they may write to.
 *
 * Identity rules:
 *   - Signed-in callers (NextAuth cookie, Bearer JWT) are their account,
 *     nothing else. A `userId` in the body is ignored.
 *   - Tenant API keys are `apikey:<id>` (no User row). Body `userId` ignored.
 *   - Unauthenticated callers are the anonymous visitor named by the signed,
 *     httpOnly `sandra_anon` cookie (see anon-identity.ts), backed by a guest
 *     User row with externalId `anon:<random>`. A body `userId` is ignored, so
 *     it can never resolve to a real or channel-linked account.
 *
 * Session rules (claimWebSession):
 *   - Channel session ids (`whatsapp:…`, `instagram:…`, any id with a colon)
 *     are refused on web routes.
 *   - An existing session is used only if the caller owns it: its userId is
 *     the caller's user id (for anonymous callers: the cookie's guest user),
 *     or — for API-key sessions, which have no user — metadata.owner matches.
 *   - Otherwise the caller gets a NEW session id (returned to the client);
 *     the foreign session is never touched and its userId never reassigned.
 *   - One exception keeps "chat anonymously, then sign in" working: a
 *     signed-in caller whose request also carries a valid visitor cookie may
 *     take over the session owned by THAT cookie's guest user.
 */

import { randomUUID } from 'node:crypto';
import type { Session } from '@prisma/client';
import type { ChannelType } from '@/lib/channels/types';
import type { SupportedLanguage } from '@/lib/i18n/types';
import type { UserRole } from '@/lib/auth/types';
import { authenticateRequest, getScopesForRole } from '@/lib/auth';
import { db, getUserById, getUserByExternalId, resolveUserByExternalId } from '@/lib/db';
import { createLogger, SandraError } from '@/lib/utils';
import { resolveLanguage } from '@/lib/i18n';
import { isAnonVisitorId, readAnonVisitorId } from './anon-identity';

const log = createLogger('security:web-chat-identity');

// Loaded lazily: the session store pulls in the memory/config stack, which
// route modules (and their tests) should not need just to import this file.
async function getSessionStore() {
  const { getPrismaSessionStore } = await import('@/lib/memory/session-store');
  return getPrismaSessionStore();
}

// ─── Caller ──────────────────────────────────────────────────────────────────

export interface WebChatCaller {
  kind: 'user' | 'apikey' | 'anon';
  /** Authenticated principal id (User id, or `apikey:<id>`). Null for anonymous. */
  authUserId: string | null;
  role: UserRole;
  scopes: string[];
  tenantId?: string;
  name: string | null;
  email: string | null;
  language?: string | null;
}

/** NextAuth session first, then Bearer JWT / tenant API key, else anonymous. */
export async function resolveWebChatCaller(request: Request): Promise<WebChatCaller> {
  // 1. NextAuth session (cookie-based, used by the web/PWA frontend).
  //    Dynamic import so test environments without next/server don't break.
  try {
    const { auth } = await import('@/auth');
    const session = await auth();
    if (session?.user?.id) {
      const user = await getUserById(db, session.user.id);
      if (user) {
        const role = (user.role as UserRole) ?? 'student';
        return {
          kind: 'user',
          authUserId: user.id,
          role,
          scopes: getScopesForRole(role),
          name: user.name,
          email: user.email,
          language: user.language,
        };
      }
    }
  } catch {
    // NextAuth unavailable (test env, or no cookies) — continue below
  }

  // 2. Bearer token or tenant API key.
  try {
    const authResult = await authenticateRequest(request);
    if (authResult.authenticated) {
      const isApiKey = authResult.user.id.startsWith('apikey:');
      return {
        kind: isApiKey ? 'apikey' : 'user',
        authUserId: authResult.user.id,
        role: authResult.user.role,
        scopes: authResult.user.scopes,
        tenantId: authResult.user.tenantId,
        name: authResult.user.name ?? null,
        email: authResult.user.email ?? null,
      };
    }
  } catch {
    // Continue with guest scopes
  }

  return {
    kind: 'anon',
    authUserId: null,
    role: 'guest',
    scopes: getScopesForRole('guest'),
    name: null,
    email: null,
  };
}

/** Guest User row for an anonymous visitor id (created on first use). */
export async function resolveAnonUser(
  visitorId: string,
  language: SupportedLanguage,
): Promise<{ id: string; language: string | null }> {
  if (!isAnonVisitorId(visitorId)) {
    throw new SandraError('Invalid anonymous visitor id', 'FORBIDDEN', 403);
  }
  const user = await resolveUserByExternalId(db, { externalId: visitorId, language, channel: 'web' });
  return { id: user.id, language: user.language };
}

/** Existing guest user for an anonymous visitor id (never creates one). */
export async function findAnonUserId(visitorId: string | null): Promise<string | null> {
  if (!visitorId || !isAnonVisitorId(visitorId)) return null;
  try {
    const user = await getUserByExternalId(db, visitorId);
    return user?.id ?? null;
  } catch {
    return null;
  }
}

/** The guest user id behind the request's verified visitor cookie, if any. */
export async function findAnonUserIdForRequest(request: Request): Promise<string | null> {
  return findAnonUserId(readAnonVisitorId(request));
}

// ─── Sessions ────────────────────────────────────────────────────────────────

export class SessionForbiddenError extends SandraError {
  constructor(message = 'This session id cannot be used here') {
    super(message, 'FORBIDDEN', 403);
    this.name = 'SessionForbiddenError';
  }
}

/**
 * Web chat sessions are client-generated UUIDs. Channel sessions are always
 * `<channel>:<id>`, so any id containing a colon is refused on web routes.
 */
export function isChannelSessionId(sessionId: string): boolean {
  return sessionId.includes(':');
}

export type SessionPrincipal =
  /** A real User row (signed-in user, or an anonymous visitor's guest user). */
  | { kind: 'user'; userId: string }
  /**
   * No User row (tenant API key `apikey:<id>`, or an anonymous visitor whose
   * guest user could not be created) — ownership lives in session metadata.
   */
  | { kind: 'key'; key: string };

function ownerKey(p: SessionPrincipal): string {
  return p.kind === 'user' ? `user:${p.userId}` : p.key;
}

function isOwnedBy(session: Session, p: SessionPrincipal): boolean {
  if (session.userId) return p.kind === 'user' && session.userId === p.userId;
  const meta = (session.metadata ?? null) as Record<string, unknown> | null;
  return typeof meta?.['owner'] === 'string' && meta['owner'] === ownerKey(p);
}

export interface ClaimedSession {
  sessionId: string;
  /** True when the requested session was refused and a new one was started. */
  rotated: boolean;
  /** True when a signed-in user took over their own anonymous session. */
  adopted: boolean;
}

export async function claimWebSession(params: {
  requestedSessionId?: string;
  principal: SessionPrincipal;
  channel: ChannelType;
  language: SupportedLanguage;
  /**
   * Guest user behind the caller's verified visitor cookie, when the caller
   * is signed in. Lets them keep the conversation they started anonymously.
   */
  adoptableAnonUserId?: string | null;
}): Promise<ClaimedSession> {
  const { requestedSessionId, principal, channel, language } = params;
  const store = await getSessionStore();

  if (requestedSessionId && isChannelSessionId(requestedSessionId)) {
    throw new SessionForbiddenError('Channel session ids cannot be used from the web chat');
  }

  const create = async (id: string): Promise<boolean> => {
    try {
      await store.createSession({
        id,
        channel,
        language,
        userId: principal.kind === 'user' ? principal.userId : undefined,
        metadata: { owner: ownerKey(principal) },
      });
      return true;
    } catch (error) {
      log.warn('Failed to create web session', {
        sessionId: id,
        error: error instanceof Error ? error.message : 'unknown',
      });
      return false;
    }
  };

  const startFresh = async (): Promise<ClaimedSession> => {
    const id = randomUUID();
    await create(id);
    return { sessionId: id, rotated: Boolean(requestedSessionId), adopted: false };
  };

  if (!requestedSessionId) return startFresh();

  let existing: Session | null;
  try {
    existing = await store.getSession(requestedSessionId);
  } catch {
    // Can't prove ownership — don't attach.
    return startFresh();
  }

  if (!existing) {
    if (await create(requestedSessionId)) {
      return { sessionId: requestedSessionId, rotated: false, adopted: false };
    }
    // Lost a creation race (or the DB refused): re-check who owns it now.
    existing = await store.getSession(requestedSessionId).catch(() => null);
    if (!existing || !isOwnedBy(existing, principal)) return startFresh();
  }

  if (isOwnedBy(existing, principal)) {
    if (existing.language !== language) {
      await store.updateSession(existing.id, { language }).catch(() => {});
    }
    return { sessionId: existing.id, rotated: false, adopted: false };
  }

  // Signed-in user continuing the conversation they started anonymously in
  // this same browser (proven by the signed visitor cookie).
  if (
    principal.kind === 'user' &&
    params.adoptableAnonUserId &&
    existing.userId &&
    existing.userId === params.adoptableAnonUserId
  ) {
    try {
      await store.updateSession(existing.id, {
        userId: principal.userId,
        language,
        metadata: { ...((existing.metadata ?? {}) as Record<string, unknown>), owner: ownerKey(principal) },
      });
      const { promoteSessionInsightsToUserMemory } = await import('@/lib/memory/session-insights');
      await promoteSessionInsightsToUserMemory(existing.id, principal.userId).catch(() => {});
      return { sessionId: existing.id, rotated: false, adopted: true };
    } catch {
      return startFresh();
    }
  }

  log.warn('Refused to attach to a session owned by someone else', { sessionId: requestedSessionId });
  return startFresh();
}

// ─── One-call binding for the web chat routes ────────────────────────────────

export interface BoundWebChat {
  sessionId: string;
  language: SupportedLanguage;
  /** User id handed to the agent (memory, history, scoped tools). */
  userId: string | undefined;
  rotated: boolean;
}

/**
 * After auth + anonymous quotas: resolve the caller's user, then claim the
 * requested session (or a fresh one) for them. Throws SessionForbiddenError
 * for channel-prefixed session ids.
 */
export async function bindWebChatSession(params: {
  request: Request;
  caller: WebChatCaller;
  /** Verified/issued visitor id — required when caller.kind === 'anon'. */
  anonVisitorId: string | null;
  requestedSessionId?: string;
  explicitLanguage?: string;
  channel: ChannelType;
}): Promise<BoundWebChat> {
  const { request, caller, anonVisitorId, requestedSessionId, channel } = params;

  if (requestedSessionId && isChannelSessionId(requestedSessionId)) {
    throw new SessionForbiddenError('Channel session ids cannot be used from the web chat');
  }

  const sessionLanguage = requestedSessionId
    ? await getSessionStore()
        .then((store) => store.getSession(requestedSessionId))
        .then((s) => s?.language ?? undefined)
        .catch(() => undefined)
    : undefined;
  const language = resolveLanguage({
    explicit: params.explicitLanguage,
    sessionLanguage: sessionLanguage ?? caller.language ?? undefined,
  });

  let principal: SessionPrincipal;
  let userId: string | undefined;
  let adoptableAnonUserId: string | null = null;

  if (caller.kind === 'anon') {
    if (!anonVisitorId) throw new SessionForbiddenError('Missing anonymous visitor identity');
    try {
      const anonUser = await resolveAnonUser(anonVisitorId, language);
      principal = { kind: 'user', userId: anonUser.id };
      userId = anonUser.id;
    } catch (error) {
      log.warn('Failed to resolve anonymous guest user', {
        error: error instanceof Error ? error.message : 'unknown',
      });
      principal = { kind: 'key', key: anonVisitorId };
      userId = undefined;
    }
  } else if (caller.kind === 'apikey') {
    principal = { kind: 'key', key: caller.authUserId! };
    userId = caller.authUserId!;
  } else {
    principal = { kind: 'user', userId: caller.authUserId! };
    userId = caller.authUserId!;
    adoptableAnonUserId = await findAnonUserIdForRequest(request);
  }

  const claimed = await claimWebSession({
    requestedSessionId,
    principal,
    channel,
    language,
    adoptableAnonUserId,
  });

  return { sessionId: claimed.sessionId, language, userId, rotated: claimed.rotated };
}

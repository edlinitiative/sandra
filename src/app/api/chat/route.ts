import { NextResponse } from 'next/server';
import { ZodError } from 'zod';
import { runSandraAgent } from '@/lib/agents';
import { classifyProviderError } from '@/lib/ai';
import { setCorrelationId, clearCorrelationId } from '@/lib/tools/resilience';
import { errorResponse, SandraError, ProviderError, ValidationError, chatInputSchema, sanitizeInput, generateRequestId, successResponse, apiErrorResponse } from '@/lib/utils';
import { env, APP_NAME } from '@/lib/config';
import { checkSlidingWindowRateLimit } from '@/lib/utils/rate-limit';
import { anonLimitResponse, getAnonChatLimiter, getClientIp } from '@/lib/security/anon-chat-limits';
import { getOrIssueAnonVisitor, readAnonVisitorId, withAnonCookie, type AnonVisitor } from '@/lib/security/anon-identity';
import { bindWebChatSession, resolveWebChatCaller, SessionForbiddenError } from '@/lib/security/web-chat-identity';

const DEMO_RESPONSES: Record<string, Record<string, string>> = {
  en: {
    default:
      `👋 Hi! I'm ${APP_NAME}, your AI assistant. I'm currently running in demo mode because no AI provider has been configured yet.\n\n**To activate me:**\n1. Add your AI API key to the \`.env\` file\n2. Restart the server\n\nIn the meantime, feel free to explore the admin dashboard!`,
    greeting:
      `👋 Hello! I'm ${APP_NAME}, your AI assistant. I'm in demo mode right now — set up an AI API key to unlock my full capabilities!`,
  },
  fr: {
    default:
      `👋 Bonjour ! Je suis ${APP_NAME}, votre assistant IA. Je fonctionne en mode démo car aucun fournisseur d'IA n'a été configuré.\n\n**Pour m'activer :**\n1. Ajoutez votre clé API IA au fichier \`.env\`\n2. Redémarrez le serveur`,
    greeting:
      `👋 Bonjour ! Je suis ${APP_NAME}, votre assistant IA. Mode démo — configurez une clé API IA pour débloquer toutes mes capacités !`,
  },
  ht: {
    default:
      `👋 Bonjou! Mwen se ${APP_NAME}, asistan AI ou. Mwen ap fonksyone nan mòd demo paske pa gen okenn founisè AI ki konfigire.\n\n**Pou aktive m :**\n1. Ajoute kle API IA ou nan fichye \`.env\` la\n2. Redmare sèvè a`,
    greeting:
      `👋 Bonjou! Mwen se ${APP_NAME}, asistan AI ou. Mwen nan mòd demo — mete yon kle API IA pou debloke tout kapasite m yo!`,
  },
};

function getDemoResponse(message: string, language: string): string {
  const lang = DEMO_RESPONSES[language] ?? DEMO_RESPONSES['en']!;
  const lower = message.toLowerCase();
  if (['hello', 'hi', 'hey', 'bonjour', 'salut', 'bonjou'].some((g) => lower.includes(g))) {
    return lang['greeting'] ?? lang['default']!;
  }
  return lang['default']!;
}

function isApiKeyMissing(): boolean {
  const key = env.OPENAI_API_KEY;
  return !key || key.length < 10 || key.startsWith('sk-your') || key === 'change-me';
}

export async function POST(request: Request) {
  const requestId = generateRequestId();
  setCorrelationId(requestId);
  let anonVisitor: AnonVisitor | null = null;

  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      const err = new ValidationError('Invalid JSON body');
      const { envelope, status } = apiErrorResponse(err, requestId);
      return NextResponse.json(envelope, { status });
    }

    const parsed = chatInputSchema.safeParse(body);

    if (!parsed.success) {
      const details = parsed.error.flatten();
      const err = new ValidationError('Invalid request', { details });
      const { envelope, status } = apiErrorResponse(err, requestId);
      return NextResponse.json(envelope, { status });
    }

    // `userId` in the body is deliberately ignored: identity comes from the
    // NextAuth session / Bearer token / API key, or for anonymous visitors
    // from the signed visitor cookie (see src/lib/security/web-chat-identity.ts).
    const { sessionId: rawSessionId, language: rawLanguage } = parsed.data;

    const clientIp = getClientIp(request);

    // Resolve auth FIRST — before any user/session rows are created — so that
    // unauthenticated visitors can be held to the anonymous quotas.
    const caller = await resolveWebChatCaller(request);
    const existingVisitorId = caller.kind === 'anon' ? readAnonVisitorId(request) : null;
    anonVisitor = caller.kind === 'anon' ? getOrIssueAnonVisitor(request) : null;

    const chatRateLimit = checkSlidingWindowRateLimit({
      key: `chat:${caller.authUserId ?? existingVisitorId ?? `ip:${clientIp}`}`,
      limit: 12,
      windowMs: 60_000,
    });

    if (!chatRateLimit.allowed) {
      const err = new SandraError(
        'Too many chat requests. Please wait a moment and try again.',
        'RATE_LIMITED',
        429,
        { retryAfterMs: chatRateLimit.retryAfterMs },
      );
      const { envelope, status } = apiErrorResponse(err, requestId);
      return withAnonCookie(
        NextResponse.json(envelope, {
          status,
          headers: {
            'Retry-After': String(Math.max(1, Math.ceil(chatRateLimit.retryAfterMs / 1000))),
            'X-RateLimit-Remaining': '0',
          },
        }),
        anonVisitor,
      );
    }

    const message = sanitizeInput(parsed.data.message);

    // Anonymous quotas (per visitor, per IP, new identities per IP, global).
    if (anonVisitor) {
      const decision = await getAnonChatLimiter().checkAndConsume({
        visitorId: anonVisitor.visitorId,
        ip: clientIp,
      });
      if (!decision.allowed) {
        return withAnonCookie(anonLimitResponse(decision, rawLanguage, requestId), anonVisitor);
      }
    }

    // Bind the caller to a session they own (or a fresh one).
    const bound = await bindWebChatSession({
      request,
      caller,
      anonVisitorId: anonVisitor?.visitorId ?? null,
      requestedSessionId: rawSessionId,
      explicitLanguage: rawLanguage,
      channel: 'web',
    });
    const { sessionId, language } = bound;
    const resolvedUserId = bound.userId;
    const scopes = caller.scopes;

    // Demo mode: return canned response when API key is not configured
    if (isApiKeyMissing()) {
      return withAnonCookie(NextResponse.json(
        successResponse(
          {
            response: getDemoResponse(message, language),
            sessionId,
            language,
            toolsUsed: [],
            retrievalUsed: false,
            demoMode: true,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          },
          { requestId },
        ),
      ), anonVisitor);
    }

    const result = await runSandraAgent({
      message,
      sessionId,
      userId: resolvedUserId,
      language,
      channel: 'web',
      scopes,
      tenantId: caller.tenantId,
      userName: caller.name,
      userEmail: caller.email,
      userRole: caller.role,
    });

    return withAnonCookie(NextResponse.json(
      successResponse(
        {
          response: result.response,
          sessionId,
          language: result.language,
          toolsUsed: result.toolsUsed,
          retrievalUsed: result.retrievalUsed,
          suggestedFollowUps: result.suggestedFollowUps ?? [],
          usage: result.tokenUsage,
        },
        { requestId },
      ),
    ), anonVisitor);
  } catch (error) {
    if (error instanceof SessionForbiddenError) {
      const { envelope, status } = apiErrorResponse(error, requestId);
      return withAnonCookie(NextResponse.json(envelope, { status }), anonVisitor);
    }

    // If the error is a provider auth or quota error, fall back to demo mode gracefully
    const isGracefulFallback =
      error instanceof ProviderError &&
      ['auth', 'quota'].includes(classifyProviderError(error));

    if (isGracefulFallback) {
      return NextResponse.json(
        successResponse(
          {
            response: getDemoResponse('', 'en'),
            sessionId: crypto.randomUUID(),
            language: 'en',
            toolsUsed: [],
            retrievalUsed: false,
            demoMode: true,
            usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          },
          { requestId },
        ),
      );
    }

    if (error instanceof ZodError) {
      const err = new ValidationError(error.message);
      const { envelope, status } = apiErrorResponse(err, requestId);
      return NextResponse.json(envelope, { status });
    }

    const { envelope, status } = apiErrorResponse(error, requestId);
    return NextResponse.json(envelope, { status });
  } finally {
    clearCorrelationId();
  }
}

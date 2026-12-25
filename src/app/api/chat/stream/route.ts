import { z } from 'zod';
import { runSandraAgentStream } from '@/lib/agents';
import { generateFollowUps } from '@/lib/agents/follow-ups';
import { setCorrelationId, clearCorrelationId } from '@/lib/tools/resilience';
import { env } from '@/lib/config';
import { getOrIssueAnonVisitor, withAnonCookie, type AnonVisitor } from '@/lib/security/anon-identity';
import { bindWebChatSession, resolveWebChatCaller, SessionForbiddenError } from '@/lib/security/web-chat-identity';
import { anonLimitResponse, getAnonChatLimiter, getClientIp } from '@/lib/security/anon-chat-limits';

const chatRequestSchema = z.object({
  message: z.string().min(1, 'Message is required').max(10000),
  sessionId: z.string().min(1).optional(),
  /** Accepted for backwards compatibility and ignored — see below. */
  userId: z.string().optional(),
  language: z.string().optional(),
  channel: z.enum(['web', 'whatsapp', 'instagram', 'email', 'voice']).optional().default('web'),
});

function isApiKeyMissing(): boolean {
  const key = env.OPENAI_API_KEY;
  return !key || key.length < 10 || key.startsWith('sk-your') || key === 'change-me';
}

/**
 * Streaming chat endpoint using Server-Sent Events (SSE).
 *
 * Events emitted:
 *   - { type: 'start', sessionId, language }
 *   - { type: 'token', data }      (partial response text)
 *   - { type: 'tool_call', data }  (tool was invoked)
 *   - { type: 'done', toolsUsed, retrievalUsed, usage }
 *   - { type: 'error', message }
 */
export async function POST(request: Request) {
  const requestId = crypto.randomUUID();
  setCorrelationId(requestId);
  let anonVisitor: AnonVisitor | null = null;

  try {
    const body = await request.json();
    const parsed = chatRequestSchema.safeParse(body);

    if (!parsed.success) {
      return new Response(
        JSON.stringify({
          error: {
            code: 'VALIDATION_ERROR',
            message: 'Invalid request',
            issues: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }

    // `userId` in the body is deliberately ignored: identity comes from the
    // NextAuth session / Bearer token / API key, or for anonymous visitors
    // from the signed visitor cookie (see src/lib/security/web-chat-identity.ts).
    const { message } = parsed.data;

    // Resolve auth FIRST — before any user/session rows are created — so that
    // unauthenticated visitors can be held to the anonymous quotas.
    const caller = await resolveWebChatCaller(request);
    anonVisitor = caller.kind === 'anon' ? getOrIssueAnonVisitor(request) : null;
    // Only authenticated integrations may label a conversation as another channel.
    const channel = caller.kind === 'anon' ? 'web' : parsed.data.channel;
    const scopes = caller.scopes;

    // Anonymous quotas (per visitor, per IP, new identities per IP, global).
    if (anonVisitor) {
      const decision = await getAnonChatLimiter().checkAndConsume({
        visitorId: anonVisitor.visitorId,
        ip: getClientIp(request),
      });
      if (!decision.allowed) {
        return withAnonCookie(anonLimitResponse(decision, parsed.data.language, requestId), anonVisitor);
      }
    }

    // Bind the caller to a session they own (or a fresh one).
    const bound = await bindWebChatSession({
      request,
      caller,
      anonVisitorId: anonVisitor?.visitorId ?? null,
      requestedSessionId: parsed.data.sessionId,
      explicitLanguage: parsed.data.language,
      channel,
    });
    const { sessionId, language } = bound;
    const resolvedUserId = bound.userId;

    const encoder = new TextEncoder();

    const stream = new ReadableStream({
      async start(controller) {
        const send = (event: Record<string, unknown>) => {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        };

        try {
          // Start event
          send({ type: 'start', sessionId, language });

          // Demo mode check
          if (isApiKeyMissing()) {
            const demoMsg =
              language === 'fr'
                ? "👋 Bonjour ! Je suis Sandra en mode démo. Configurez la clé API OpenAI pour activer toutes mes capacités."
                : language === 'ht'
                  ? "👋 Bonjou! Mwen se Sandra nan mòd demo. Mete kle API OpenAI pou aktive tout kapasite mwen yo."
                  : "👋 Hi! I'm Sandra running in demo mode. Set up the OpenAI API key to unlock my full capabilities.";

            // Simulate streaming by chunking the demo message
            const words = demoMsg.split(' ');
            for (let i = 0; i < words.length; i++) {
              const chunk = (i === 0 ? '' : ' ') + words[i]!;
              send({ type: 'token', data: chunk });
              // Small delay to simulate streaming (only in demo mode)
              await new Promise((r) => setTimeout(r, 30));
            }

            send({
              type: 'done',
              sessionId,
              response: demoMsg,
              toolsUsed: [],
              retrievalUsed: false,
              suggestedFollowUps: generateFollowUps([], language),
              demoMode: true,
              usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
            });
            controller.close();
            return;
          }

          // True token-level streaming via runSandraAgentStream
          for await (const event of runSandraAgentStream({
            message,
            sessionId,
            userId: resolvedUserId,
            language,
            channel,
            scopes,
            tenantId: caller.tenantId,
            userName: caller.name,
            userEmail: caller.email,
            userRole: caller.role,
          })) {
            switch (event.type) {
              case 'token':
                send({ type: 'token', data: event.data });
                break;
              case 'tool_call':
                send({ type: 'tool_call', data: event.data });
                break;
              case 'error':
                send({ type: 'error', message: event.data });
                break;
              case 'done':
                send({
                  type: 'done',
                  sessionId: event.data.sessionId,
                  response: event.data.response,
                  toolsUsed: event.data.toolsUsed,
                  retrievalUsed: event.data.retrievalUsed,
                  suggestedFollowUps: event.data.suggestedFollowUps,
                  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
                });
                break;
              case 'tool_result':
                // Internal event — not forwarded individually
                break;
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'An unexpected error occurred';
          send({ type: 'error', message });
        } finally {
          controller.close();
        }
      },
    });

    return withAnonCookie(
      new Response(stream, {
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        },
      }),
      anonVisitor,
    );
  } catch (error) {
    if (error instanceof SessionForbiddenError) {
      return withAnonCookie(
        new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: error.message } }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        }),
        anonVisitor,
      );
    }
    return new Response(
      JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Failed to process request' } }),
      { status: 500, headers: { 'Content-Type': 'application/json' } },
    );
  } finally {
    clearCorrelationId();
  }
}

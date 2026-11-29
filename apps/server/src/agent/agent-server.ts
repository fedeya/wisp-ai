import { timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { getRequestListener, type HttpBindings } from '@hono/node-server';
import { RESPONSE_ALREADY_SENT } from '@hono/node-server/utils/response';
import { Effect } from 'effect';
import type { Chat } from '../chat/events.ts';
import type { PromiseChatGPTAuth } from '../auth/index.ts';
import type { PromiseModelConnections } from '../models/connections.ts';
import type { ModelFailures } from '../models/model-failures.ts';
import { proxyConnectionModel } from '../models/model-proxy.ts';
import { createModelProxy } from '../models/model-proxy.ts';
import type { WebSearch } from '#/integrations/search';
import { chooseChatModel } from '../chat/chat-model.ts';
interface AgentDependencies {
  token: string;
  auth: PromiseChatGPTAuth;
  connections: Pick<PromiseModelConnections, 'models' | 'selection' | 'forward'>;
  /** Records why model requests failed, for chat telemetry. */
  modelFailures?: ModelFailures;
  webSearch: WebSearch['Service'];
  capabilitySettings: { enabled: (id: string) => boolean };
  getChats: () => readonly Chat[];
}
type AgentContext = Context<{ Bindings: HttpBindings }>;
// The agent shows these messages to the model, so they are passed through unsanitized.
const failure = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const createAgentApp = Effect.fnUntraced(function* (deps: AgentDependencies) {
  // Runs migrated services from the Hono handlers; a hang-up interrupts the run.
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const proxyChatGPT = yield* createModelProxy(deps.auth, deps.modelFailures);
  const { token, connections, webSearch, capabilitySettings, getChats } = deps;
  const expected = Buffer.from('Bearer ' + token);
  const app = new Hono<{ Bindings: HttpBindings }>();
  app.notFound((c) => c.body(null, 404));
  app.use(async (c, next) => {
    const supplied = Buffer.from(c.req.header('authorization') || '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return c.text('Forbidden', 403);
    }
    await next();
    return undefined;
  });

  // Model proxies stream on the raw Node request and response.
  const proxy =
    (forward: (c: AgentContext) => Promise<void>) =>
    async (c: AgentContext): Promise<Response> => {
      const { outgoing } = c.env;
      try {
        await forward(c);
      } catch (e) {
        if (outgoing.headersSent) {
          outgoing.destroy();
        } else {
          outgoing
            .writeHead(503, { 'content-type': 'application/json', 'x-wisp-model-error': 'true' })
            .end(
              JSON.stringify({
                error: { message: e instanceof Error ? e.message : 'Model request failed' },
              }),
            );
        }
      }
      return RESPONSE_ALREADY_SENT;
    };
  app.post(
    '/model/responses',
    proxy((c) => proxyChatGPT(c.env.incoming, c.env.outgoing)),
  );
  app.post(
    '/model/connections/*',
    proxy((c) =>
      proxyConnectionModel(c.env.incoming, c.env.outgoing, connections, deps.modelFailures),
    ),
  );

  app.get('/session-model', async (c) => {
    try {
      const id = c.req.query('session');
      const chat = getChats().find((chat) => chat.agentSession === id && chat.status === 'working');
      if (!chat?.modelSettings) {
        throw Error('No model selected for this turn.');
      }
      const models = await connections.models();
      const selected = chooseChatModel(models, chat.modelSettings.model, chat.modelSettings.effort);
      return c.json({
        ...selected,
        ...(await connections.selection(selected.model)),
        webSearchAvailable:
          capabilitySettings.enabled('tool:web_search') &&
          (await runPromise(webSearch.provider(selected.model))) !== undefined,
        contextWindow: models.find((m) => m.slug === selected.model)?.contextWindow,
      });
    } catch (error) {
      return c.text(failure(error), 503);
    }
  });

  return app;
});
// Node listener for the loopback agent server.
export function createAgentHandler(deps: AgentDependencies) {
  return createAgentApp(deps).pipe(Effect.map((app) => getRequestListener(app.fetch)));
}

import { Hono } from 'hono';
import { validator } from 'hono/validator';
import { Effect, Option, Schema } from 'effect';
import {
  desktopRoutes as routes,
  type DesktopRoute,
  type DesktopRoutes,
  type DesktopRouteReply,
} from '@wisp/protocol/desktop-routes';
import type { Status } from '@wisp/protocol/desktop';
import type * as McpManager from '@wisp/agent/mcp-manager';
import type { ModelConnections } from '../models/connections.ts';
import type { WebSearch } from '#/integrations/search';
import type { PromiseChatGPTAuth } from '../auth/index.ts';
import type { CapabilitySettings } from '#/capabilities';
import type { PanelRepository } from '../panels/repo.ts';
import type { RoutineRepository } from '../routines/repo.ts';
import { openChat, isWorking } from '../chat/chat-lifecycle.ts';
import { errorMessage } from '../errors.ts';
import { SessionState } from '#/session';
import type { SnapshotPublisher } from '../game/snapshot-publisher.ts';
// Called by the Rust host around addon installs; not part of the webview contract.
export const wowTransportInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal('pause') }),
  Schema.Struct({
    action: Schema.Literal('resume'),
    wow: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  }),
]);
interface DesktopDependencies {
  auth: PromiseChatGPTAuth;
  connections: ModelConnections['Service'];
  webSearch: WebSearch['Service'];
  capabilitySettings: Pick<CapabilitySettings['Service'], 'set' | 'publish'>;
  mcpManager: McpManager.Interface;
  panelRepository: PanelRepository['Service'];
  routineRepository: RoutineRepository['Service'];
  accountOperation: <T>(operation: () => Promise<T>) => Promise<T>;
  updateModel: (model: string) => Promise<void>;
  /** The status the desktop polls, read when it asks. */
  status: Effect.Effect<Status, unknown>;
  readSimulationCharacter: () => Promise<unknown>;
  setCapability: (id: string, enabled: boolean) => Effect.Effect<void, unknown>;
  setWowTransport: (input: typeof wowTransportInput.Type) => Effect.Effect<void, unknown>;
  setAppUpdate: (version: string | null) => void;
  setFeature: (id: string, enabled: boolean | null) => Promise<void>;
  refreshMcpCatalog: Effect.Effect<void>;
  requestStop: () => void;
  /** Told when the desktop changes routines, panels, capabilities or the app update. */
  snapshot: Pick<SnapshotPublisher['Service'], 'invalidate'>;
}
// Decodes the JSON body. A failure throws, so onError answers 400 with its
// message like any other failure.
const json = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownSync(schema);
  return validator('json', (body): S['Type'] => decode(body));
};
const ok = { ok: true } as const;
export const createDesktopApp = Effect.fnUntraced(function* (deps: DesktopDependencies) {
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const session = yield* SessionState;
  const {
    auth,
    connections,
    webSearch,
    capabilitySettings,
    mcpManager,
    panelRepository,
    routineRepository,
    accountOperation,
    snapshot,
  } = deps;
  return new Hono()
    .onError((error, c) => c.json({ error: errorMessage(error) }, 400))
    .notFound((c) => c.json({ error: 'Unknown desktop request' }, 404))
    .use(async (c, next) => {
      await next();
      c.header('cache-control', 'no-store');
    })
    .get('/status', (c) => runPromise(deps.status).then((status) => c.json(status)))
    .get('/auth/models', async (c) =>
      c.json(
        await accountOperation(async () => ({ models: await runPromise(connections.models) })),
      ),
    )
    .post('/auth/start', json(routes['/auth/start'].input), async (c) => {
      const { profileId, newAccount } = c.req.valid('json');
      return c.json(await accountOperation(() => auth.beginSignIn(profileId, newAccount)));
    })
    .post('/auth/cancel', async (c) => {
      await auth.cancel();
      return c.json(auth.state());
    })
    .post('/auth/disconnect', async (c) => c.json(await accountOperation(() => auth.disconnect())))
    .post('/auth/select', json(routes['/auth/select'].input), async (c) =>
      c.json(await accountOperation(() => auth.select(c.req.valid('json').profileId))),
    )
    .post('/auth/model', json(routes['/auth/model'].input), async (c) => {
      const { model } = c.req.valid('json');
      await accountOperation(async () => {
        if (!(await runPromise(connections.models)).some((m) => m.slug === model)) {
          throw Error('Choose an available model.');
        }
        await deps.updateModel(model);
      });
      return c.json({ ok: true as const, model });
    })
    .post('/connections/save', json(routes['/connections/save'].input), async (c) =>
      c.json(await accountOperation(() => runPromise(connections.save(c.req.valid('json'))))),
    )
    .post('/connections/test', json(routes['/connections/test'].input), async (c) => {
      await accountOperation(() => runPromise(connections.test(c.req.valid('json'))));
      return c.json(ok);
    })
    .post('/connections/discover', json(routes['/connections/discover'].input), async (c) =>
      c.json(await accountOperation(() => runPromise(connections.discover(c.req.valid('json'))))),
    )
    .post('/connections/remove', json(routes['/connections/remove'].input), async (c) => {
      await accountOperation(() => runPromise(connections.remove(c.req.valid('json').id)));
      return c.json(ok);
    })
    .post('/search/save', json(routes['/search/save'].input), async (c) =>
      c.json(await accountOperation(() => runPromise(webSearch.save(c.req.valid('json'))))),
    )
    .post('/search/test', json(routes['/search/test'].input), async (c) => {
      await accountOperation(() => runPromise(webSearch.test(c.req.valid('json'))));
      return c.json(ok);
    })
    .post('/search/remove-exa', json(routes['/search/remove-exa'].input), async (c) =>
      c.json(await accountOperation(() => runPromise(webSearch.removeExa))),
    )
    .post('/integrations/set', json(routes['/integrations/set'].input), async (c) => {
      const { id, enabled } = c.req.valid('json');
      await runPromise(deps.setCapability(id, enabled).pipe(Effect.andThen(snapshot.invalidate)));
      return c.json(ok);
    })
    .post('/mcps/test', json(routes['/mcps/test'].input), async (c) =>
      c.json(await runPromise(mcpManager.test(c.req.valid('json')))),
    )
    .post('/mcps/save', json(routes['/mcps/save'].input), async (c) => {
      const setup = c.req.valid('json');
      const result = await runPromise(
        Effect.gen(function* () {
          const tested = yield* mcpManager.save(setup);
          yield* deps.refreshMcpCatalog;
          yield* capabilitySettings.set('mcp:' + setup.server.name, setup.server.enabled);
          yield* snapshot.invalidate;
          return tested;
        }),
      );
      return c.json(result);
    })
    .post('/mcps/remove', json(routes['/mcps/remove'].input), async (c) => {
      const { name } = c.req.valid('json');
      await runPromise(
        Effect.gen(function* () {
          yield* mcpManager.remove(name);
          yield* deps.refreshMcpCatalog;
          yield* capabilitySettings.publish;
          yield* snapshot.invalidate;
        }),
      );
      return c.json(ok);
    })
    .post('/panels/action', json(routes['/panels/action'].input), async (c) => {
      const { characterKey, id, action } = c.req.valid('json');
      if (!(await runPromise(panelRepository.list(characterKey))).some((p) => p.id === id)) {
        throw Error('Panel not found');
      }
      if (action === 'remove') {
        await runPromise(panelRepository.mutate(characterKey, { operation: 'remove', id }));
        await runPromise(snapshot.invalidate);
      } else {
        if (characterKey !== (await runPromise(session.get)).currentCharacterKey) {
          throw Error('Log into this character first');
        }
        const panelCommand = { seq: Date.now(), id, characterKey, action };
        await runPromise(session.update((state) => ({ ...state, panelCommand })));
      }
      return c.json(ok);
    })
    .post('/routines/action', json(routes['/routines/action'].input), async (c) => {
      const { characterKey, operation, id } = c.req.valid('json');
      await runPromise(routineRepository.mutate(characterKey, { operation, id }));
      await runPromise(snapshot.invalidate);
      return c.json(ok);
    })
    .post('/routines/open', json(routes['/routines/open'].input), async (c) => {
      const state = await runPromise(session.get);
      const key = state.currentCharacterKey;
      const run = key
        ? Option.getOrUndefined(
            await runPromise(routineRepository.getRun(c.req.valid('json').id, key)),
          )
        : undefined;
      const chat = run && state.chats.find((chat) => chat.id === run.id);
      if (!run || !chat) {
        throw Error('Log into the character first; the conversation must still exist');
      }
      if (isWorking(chat)) {
        throw Error('Wait for the routine to finish');
      }
      openChat(chat);
      const routineCommand = { seq: Date.now(), id: run.id };
      // Also tells the subscribers that the chat was opened in place.
      await runPromise(
        session.update((current) => ({ ...current, activeChat: run.id, routineCommand })),
      );
      return c.json(ok);
    })
    .post('/simulator/character', async (c) => c.json(await deps.readSimulationCharacter()))
    .post('/app-update', json(routes['/app-update'].input), async (c) => {
      deps.setAppUpdate(c.req.valid('json').version);
      await runPromise(snapshot.invalidate);
      return c.json(ok);
    })
    .post('/features/set', json(routes['/features/set'].input), async (c) => {
      const { id, enabled } = c.req.valid('json');
      await deps.setFeature(id, enabled);
      return c.json(ok);
    })
    .post('/addon/transport', json(wowTransportInput), async (c) => {
      await runPromise(deps.setWowTransport(c.req.valid('json')));
      return c.json(ok);
    })
    .post('/stop', async (c) => {
      if ((await runPromise(session.get)).chats.some(isWorking)) {
        throw Error('Wait for the active turn before stopping Wisp');
      }
      deps.requestStop();
      return c.json(ok);
    });
});
export type DesktopApp = Effect.Success<ReturnType<typeof createDesktopApp>>;
// Compile-time proof that every contract route is served with a reply its
// output schema accepts. A drifting route surfaces here by name.
type Served = DesktopApp extends Hono<infer _E, infer S> ? S : never;
type ServedReply<P extends DesktopRoute> =
  Served extends Record<P, Record<`$${DesktopRoutes[P]['method']}`, { output: infer O }>>
    ? O
    : { missing: P };
type Drift = {
  [P in DesktopRoute]: ServedReply<P> extends DesktopRouteReply<P> ? never : P;
}[DesktopRoute];
const contractHolds: [Drift] extends [never] ? true : Drift = true;
void contractHolds;

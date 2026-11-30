// @effect-migrated
import { describe, expect, layer } from '@effect/vitest';
import { Context, Effect, FileSystem, Layer, Path, Ref, Schema, Stream } from 'effect';
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from 'effect/http';
import { layerSecureRandom } from '@effect/platform-node/NodeCrypto';
import { layer as nodeServices } from '@effect/platform-node/NodeServices';
import { McpManager } from '@wisp/agent/mcp';
import type { Status } from '@wisp/protocol/desktop';
import { AccountOperations } from '#/auth';
import { CapabilitySettings } from '#/capabilities';
import { WebSearch } from '#/integrations/search';
import { initialSession, layerFrom, SessionState } from '#/session';
import { authHandlers } from '../../src/auth/api.ts';
import { ChatGPTAuth } from '../../src/auth/chatgpt.ts';
import { HostOperationError } from '#/platform/errors';
import { featureHandlers } from '../../src/features/api.ts';
import { Features } from '../../src/features/flags.ts';
import { addonHandlers, appUpdateHandlers, GameControl, SnapshotPublisher } from '#/game';
import {
  DesktopHost,
  desktopMiddlewareLayer,
  desktopServerLayer,
  desktopTokenLayer,
} from '../../src/http/desktop.ts';
import { McpCapabilities, mcpHandlers } from '#/integrations/mcp';
import { searchHandlers } from '../../src/integrations/search/api.ts';
import { SimulationCharacter, simulatorHandlers } from '../../src/integrations/simulation/api.ts';
import { connectionHandlers, ModelConnections, modelHandlers } from '#/models';
import { panelHandlers, PanelRepository } from '#/panels';
import { routineHandlers, RoutineRepository } from '#/routines';

const authState = {
  status: 'signed_out' as const,
  revision: 1,
  activeId: null,
  account: null,
  message: '',
  profiles: [],
};
const panel = {
  id: 'materials',
  characterKey: 'mage',
  title: 'Materials',
  updatedAt: 1,
  ui: [{ id: 'card', kind: 'card' as const, title: 'Materials' }],
  references: {},
  bindings: [],
};
const status: Status = {
  ready: true,
  gameConnected: false,
  model: 'luna',
  activeTurns: 0,
  auth: authState,
  connections: [],
  mcps: [],
  integrations: [],
  panels: [],
  routines: [],
  routineRuns: [],
  characters: {},
  appUpdate: null,
  features: { channel: 'stable', flags: [] },
};

/** What the services behind the handlers were asked to do, in order. */
class Calls extends Context.Service<
  Calls,
  {
    readonly record: (call: string) => Effect.Effect<void>;
    /** The calls so far; the next take starts empty. */
    readonly take: Effect.Effect<readonly string[]>;
    /** The status the host reads, which a test can break. */
    readonly status: Ref.Ref<Status>;
  }
>()('test/Calls') {}

const calls = Layer.effect(
  Calls,
  Effect.gen(function* () {
    const ref = yield* Ref.make<readonly string[]>([]);
    return Calls.of({
      record: (call) => Ref.update(ref, (all) => [...all, call]),
      take: Ref.getAndSet(ref, []),
      status: yield* Ref.make(status),
    });
  }),
);

const takeCalls = Effect.gen(function* () {
  return yield* (yield* Calls).take;
});

/** The domain services and the composition root's ports, recording what they are asked. */
const doubles = Layer.unwrap(
  Effect.gen(function* () {
    const { record, status: current } = yield* Calls;
    return Layer.mergeAll(
      Layer.succeed(
        AccountOperations,
        AccountOperations.of({
          busy: Effect.succeed(false),
          run: (operation) => record('account').pipe(Effect.andThen(operation)),
          completed: Stream.empty,
          saveModel: (model) => record('saveModel ' + model),
        }),
      ),
      Layer.succeed(
        GameControl,
        GameControl.of({
          setAppUpdate: (version) => record('appUpdate ' + String(version)),
          setWowTransport: (input) =>
            input.action === 'resume' && input.wow === 'stopping'
              ? Effect.fail(new HostOperationError({ cause: Error('Wisp is stopping.') }))
              : record('transport ' + JSON.stringify(input)),
        }),
      ),
      Layer.succeed(
        DesktopHost,
        DesktopHost.of({
          status: Ref.get(current),
          requestStop: record('stop'),
        }),
      ),
      Layer.succeed(
        SnapshotPublisher,
        SnapshotPublisher.of({ invalidate: record('invalidate'), flush: Effect.void }),
      ),
      Layer.succeed(
        McpCapabilities,
        McpCapabilities.of({
          refreshCatalog: Effect.void,
          applySavedSettings: () => Effect.void,
          setCapability: (id, enabled) =>
            Effect.as(record(`capability ${id} ${String(enabled)}`), undefined),
        }),
      ),
      Layer.succeed(
        SimulationCharacter,
        SimulationCharacter.of({
          read: () =>
            Effect.fail(
              new HostOperationError({
                cause: Error('Connect WoW and enable Character readings first.'),
              }),
            ),
        }),
      ),
      Layer.mock(ChatGPTAuth, {
        state: Effect.succeed(authState),
        cancel: Effect.void,
        beginSignIn: (options) =>
          record('signIn ' + JSON.stringify(options)).pipe(
            Effect.as({ authorizationUrl: 'https://auth.example/authorize' }),
          ),
      }),
      Layer.mock(ModelConnections, {
        models: Effect.succeed([{ slug: 'luna', displayName: 'Luna', efforts: [] }]),
        remove: (id) => record('remove ' + id),
      }),
      Layer.mock(PanelRepository, { list: () => Effect.succeed([panel]) }),
      Layer.mock(Features, {
        channel: 'stable',
        set: (id, enabled) => record(`feature ${id} ${String(enabled)}`),
      }),
      Layer.mock(WebSearch, {}),
      Layer.mock(McpManager.Service, { bundled: [] }),
      Layer.mock(CapabilitySettings, { agentFile: '' }),
      Layer.mock(RoutineRepository, {}),
    );
  }),
);

const Identity = Schema.Struct({ port: Schema.Int, token: Schema.String, pid: Schema.Int });

/** The desktop server on a free port, as the Rust host finds it in `desktop.json`. */
class Desktop extends Context.Service<
  Desktop,
  { readonly url: (route: string) => string; readonly token: string; readonly pid: number }
>()('test/Desktop') {}

const desktop = Layer.effect(
  Desktop,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtime = yield* fs.makeTempDirectoryScoped();
    yield* Layer.build(
      desktopServerLayer({ runtime, port: 0 }).pipe(
        Layer.provide([
          authHandlers,
          connectionHandlers,
          searchHandlers,
          modelHandlers,
          mcpHandlers,
          panelHandlers,
          routineHandlers,
          simulatorHandlers,
          appUpdateHandlers,
          addonHandlers,
          featureHandlers,
        ]),
        Layer.provide(desktopMiddlewareLayer),
        Layer.provide(desktopTokenLayer),
      ),
    );
    const identity = yield* Schema.decodeEffect(Schema.fromJsonString(Identity))(
      yield* fs.readFileString(path.join(runtime, 'desktop.json')),
    );
    return Desktop.of({
      url: (route) => `http://127.0.0.1:${identity.port}${route}`,
      token: identity.token,
      pid: identity.pid,
    });
  }),
);

interface Sent {
  readonly method?: 'GET' | 'POST';
  /** Sends the session's token unless false; a string replaces the whole header. */
  readonly authorization?: false | string;
  readonly origin?: string;
  /** A JSON body as text, sent as is; a value is encoded first. */
  readonly body?: unknown;
  /** The body's `content-type`, `application/json` unless given; false sends none. */
  readonly contentType?: false | string;
  /** The body as these chunks, sent with no `content-length`. */
  readonly chunks?: readonly string[];
}

/** Sends a request as the Rust host does, and reads the parts of the reply it sees. */
const send = Effect.fnUntraced(function* (route: string, sent: Sent = {}) {
  const { url, token } = yield* Desktop;
  const client = yield* HttpClient.HttpClient;
  const authorization = sent.authorization ?? 'Bearer ' + token;
  let request = HttpClientRequest.make(sent.method ?? (sent.body === undefined ? 'GET' : 'POST'))(
    url(route),
  );
  if (authorization !== false) {
    request = HttpClientRequest.setHeader(request, 'authorization', authorization);
  }
  if (sent.origin !== undefined) {
    request = HttpClientRequest.setHeader(request, 'origin', sent.origin);
  }
  if (sent.body !== undefined) {
    // Bytes, because `fetch` adds `text/plain` to a string body that names no type.
    const bytes = new TextEncoder().encode(
      typeof sent.body === 'string' ? sent.body : JSON.stringify(sent.body),
    );
    request =
      sent.contentType === false
        ? HttpClientRequest.setBody(request, HttpBody.raw(bytes))
        : HttpClientRequest.bodyUint8Array(request, bytes, sent.contentType ?? 'application/json');
  }
  if (sent.chunks !== undefined) {
    request = HttpClientRequest.bodyStream(
      HttpClientRequest.setMethod(request, 'POST'),
      Stream.fromIterable(sent.chunks).pipe(Stream.encodeText),
      { contentType: 'application/json' },
    );
  }
  const response = yield* client.execute(request);
  return {
    status: response.status,
    contentType: response.headers['content-type'],
    cacheControl: response.headers['cache-control'],
    body: yield* response.text,
  };
});

const refusal = (status: number, error: string) => ({
  status,
  contentType: 'application/json',
  cacheControl: 'no-store',
  body: JSON.stringify({ error }),
});

const forbidden = (body: string) => ({
  status: 403,
  contentType: 'text/plain; charset=UTF-8',
  cacheControl: undefined,
  body,
});

const showPanel = (characterKey: string, id = 'materials') => ({
  body: { characterKey, id, action: 'show' },
});

const ok = {
  status: 200,
  contentType: 'application/json',
  cacheControl: 'no-store',
  body: '{"ok":true}',
};

layer(
  desktop.pipe(
    Layer.provideMerge(doubles),
    Layer.provideMerge(layerFrom({ ...initialSession(), currentCharacterKey: 'mage' })),
    Layer.provideMerge(calls),
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provide([nodeServices, layerSecureRandom]),
  ),
)('desktop server', (it) => {
  it.effect('tells the Rust host its port, token and process in desktop.json', () =>
    Effect.gen(function* () {
      const { pid, token } = yield* Desktop;
      expect(pid).toBe(process.pid);
      expect(token).toMatch(/^[0-9a-f]{64}$/);
    }),
  );

  it.effect('admits only the session token without a browser origin', () =>
    Effect.gen(function* () {
      const { token } = yield* Desktop;
      expect(yield* send('/status', { authorization: false })).toEqual(forbidden('Forbidden'));
      expect(yield* send('/status', { authorization: 'Bearer wrong' })).toEqual(
        forbidden('Forbidden'),
      );
      // The whole header is compared, as the Rust host sends it.
      expect(yield* send('/status', { authorization: 'bearer ' + token })).toEqual(
        forbidden('Forbidden'),
      );
      expect(yield* send('/nope', { method: 'POST', authorization: false })).toEqual(
        forbidden('Forbidden'),
      );
      expect(yield* send('/status', { origin: 'https://example.com' })).toEqual(
        forbidden('Browser origins are not allowed'),
      );
      expect(yield* takeCalls).toEqual([]);
    }),
  );

  it.effect('serves the status uncached', () =>
    Effect.gen(function* () {
      const response = yield* send('/status');
      expect(response).toMatchObject({
        status: 200,
        contentType: 'application/json',
        cacheControl: 'no-store',
      });
      expect(JSON.parse(response.body)).toEqual(status);
    }),
  );

  it.effect('refuses unknown routes and methods', () =>
    Effect.gen(function* () {
      for (const [route, sent] of [
        ['/nope', { method: 'POST' }],
        ['/auth/start', {}],
        ['/status', { body: {} }],
        ['/addon/transport', {}],
      ] as const) {
        expect(yield* send(route, sent)).toEqual(refusal(404, 'Unknown desktop request'));
      }
    }),
  );

  it.effect('refuses a body over the limit before anything reads it', () =>
    Effect.gen(function* () {
      const tooLarge = {
        status: 400,
        contentType: 'application/json',
        cacheControl: undefined,
        body: '{"error":"Request is too large"}',
      };
      const padding = { padding: 'x'.repeat(512 * 1024 + 1) };
      expect(yield* send('/integrations/set', { body: padding })).toEqual(tooLarge);
      expect(yield* send('/auth/cancel', { body: padding })).toEqual(tooLarge);
      expect(yield* send('/nope', { body: padding })).toEqual(tooLarge);
      expect(yield* takeCalls).toEqual([]);
    }),
  );

  it.effect('validates contract inputs before any service runs', () =>
    Effect.gen(function* () {
      expect(
        yield* send('/integrations/set', { body: { id: 'tool:x', enabled: 'false' } }),
      ).toEqual(refusal(400, 'Expected boolean at ["enabled"]'));
      expect(yield* send('/connections/remove', { body: '{' })).toEqual(
        refusal(400, 'Malformed JSON in request body'),
      );
      expect(yield* send('/auth/start', { body: '' })).toEqual(
        refusal(400, 'Malformed JSON in request body'),
      );
      expect(yield* send('/search/remove-exa', { body: { a: 1 } })).toEqual(
        refusal(400, 'Expected never at ["a"]'),
      );
      expect(yield* takeCalls).toEqual([]);
    }),
  );

  it.effect('signs in through the account queue', () =>
    Effect.gen(function* () {
      expect(yield* send('/auth/start', { body: { newAccount: true } })).toEqual({
        ...ok,
        body: '{"authorizationUrl":"https://auth.example/authorize"}',
      });
      expect(yield* takeCalls).toEqual(['account', 'signIn {"newAccount":true}']);
      // A reply is encoded with its schema, so its keys come in the schema's order.
      const cancelled = yield* send('/auth/cancel', { body: {} });
      expect(cancelled).toMatchObject({ status: 200, cacheControl: 'no-store' });
      expect(JSON.parse(cancelled.body)).toEqual(authState);
    }),
  );

  it.effect('changes the model only to an available one', () =>
    Effect.gen(function* () {
      expect(yield* send('/auth/model', { body: { model: 'sol' } })).toEqual(
        refusal(400, 'Choose an available model.'),
      );
      expect(yield* takeCalls).toEqual(['account']);
      expect(yield* send('/auth/model', { body: { model: 'luna' } })).toEqual({
        ...ok,
        body: '{"ok":true,"model":"luna"}',
      });
      expect(yield* takeCalls).toEqual(['account', 'saveModel luna']);
      expect(
        yield* send('/connections/remove', {
          body: { id: '3f2c1b9e-8d4a-4f6b-9c2e-1a2b3c4d5e6f' },
        }),
      ).toEqual(ok);
      expect(yield* takeCalls).toMatchObject(['account', expect.stringMatching(/^remove /)]);
    }),
  );

  // The addon hears about it from `CapabilitySettings.changes`, not from the handler.
  it.effect('switches a capability', () =>
    Effect.gen(function* () {
      expect(yield* send('/integrations/set', { body: { id: 'tool:x', enabled: false } })).toEqual(
        ok,
      );
      expect(yield* takeCalls).toEqual(['capability tool:x false']);
    }),
  );

  it.effect('sends panel commands only for the logged-in character', () =>
    Effect.gen(function* () {
      expect(yield* send('/panels/action', showPanel('warrior'))).toEqual(
        refusal(400, 'Log into this character first'),
      );
      expect(yield* send('/panels/action', showPanel('mage', 'nope'))).toEqual(
        refusal(400, 'Panel not found'),
      );
      expect(yield* send('/panels/action', showPanel('mage'))).toEqual(ok);
      expect((yield* (yield* SessionState).get).panelCommand).toEqual(
        expect.objectContaining({ id: 'materials', characterKey: 'mage', action: 'show' }),
      );
    }),
  );

  it.effect('lets the addon installer pause and resume the WoW transport', () =>
    Effect.gen(function* () {
      expect(
        yield* send('/addon/transport', { body: { action: 'resume', wow: 'E:\\WoW' } }),
      ).toEqual(ok);
      expect(yield* takeCalls).toEqual(['transport {"action":"resume","wow":"E:\\\\WoW"}']);
      expect((yield* send('/addon/transport', { body: { action: 'install' } })).status).toBe(400);
      expect(
        yield* send('/addon/transport', { body: { action: 'resume', wow: 'stopping' } }),
      ).toEqual(refusal(400, 'Wisp is stopping.'));
    }),
  );

  it.effect('records the app update the game announces', () =>
    Effect.gen(function* () {
      expect(yield* send('/app-update', { body: { version: '0.0.9' } })).toEqual(ok);
      expect(yield* send('/app-update', { body: { version: null } })).toEqual(ok);
      expect(yield* send('/app-update', { body: { version: '' } })).toEqual(
        refusal(400, 'Expected a value with a length of at least 1 at ["version"]'),
      );
      expect(yield* takeCalls).toEqual([
        'appUpdate 0.0.9',
        'invalidate',
        'appUpdate null',
        'invalidate',
      ]);
    }),
  );

  it.effect('saves or clears a feature flag override', () =>
    Effect.gen(function* () {
      expect(yield* send('/features/set', { body: { id: 'new_panel', enabled: true } })).toEqual(
        ok,
      );
      expect(yield* send('/features/set', { body: { id: 'new_panel', enabled: null } })).toEqual(
        ok,
      );
      expect(yield* send('/features/set', { body: { id: 'New Panel', enabled: true } })).toEqual(
        refusal(400, 'Use lower_snake_case feature names. at ["id"]'),
      );
      expect(yield* takeCalls).toEqual(['feature new_panel true', 'feature new_panel null']);
    }),
  );

  it.effect('answers a failed operation with its message', () =>
    Effect.gen(function* () {
      expect(yield* send('/simulator/character', { body: {} })).toEqual(
        refusal(400, 'Connect WoW and enable Character readings first.'),
      );
    }),
  );

  describe('what differs from the Hono server it replaced', () => {
    const featureOn = { id: 'new_panel', enabled: true };

    it.effect('reads a body without a content-type as JSON, as the Rust host never omits it', () =>
      Effect.gen(function* () {
        expect(yield* send('/features/set', { body: featureOn, contentType: false })).toEqual(ok);
        expect(yield* takeCalls).toEqual(['feature new_panel true']);
      }),
    );

    it.effect('answers a body that is not JSON with a refusal the Rust host can show', () =>
      Effect.gen(function* () {
        expect(
          yield* send('/features/set', { body: featureOn, contentType: 'text/plain' }),
        ).toEqual(refusal(400, 'Unsupported content-type: text/plain'));
        expect(
          yield* send('/features/set', {
            body: 'id=new_panel',
            contentType: 'application/x-www-form-urlencoded; charset=utf-8',
          }),
        ).toEqual(refusal(400, 'Unsupported content-type: application/x-www-form-urlencoded'));
        expect(yield* takeCalls).toEqual([]);
      }),
    );

    it.effect('refuses a chunked body over the limit like one that announces its size', () =>
      Effect.gen(function* () {
        const chunk = 'x'.repeat(200_000);
        const response = yield* send('/integrations/set', {
          chunks: ['{"padding":"', chunk, chunk, chunk, '"}'],
        });
        expect(response).toMatchObject({
          status: 400,
          contentType: 'application/json',
          body: '{"error":"Request is too large"}',
        });
        // A chunked body within the limit is read as usual.
        expect(
          yield* send('/integrations/set', {
            chunks: ['{"id":"tool:x",', '"enabled":false}'],
          }),
        ).toEqual(ok);
        expect(yield* takeCalls).toEqual(['capability tool:x false']);
      }),
    );

    it.effect('answers a reply that fails its schema with a 500 that says so', () =>
      Effect.gen(function* () {
        const { status: current } = yield* Calls;
        yield* Ref.set(current, { ...status, activeTurns: -1 });
        const response = yield* send('/status').pipe(Effect.ensuring(Ref.set(current, status)));
        expect(response).toEqual({
          status: 500,
          contentType: 'application/json',
          cacheControl: 'no-store',
          body: '{"error":"Wisp could not build a valid reply"}',
        });
        // The server is still serving after the bad reply.
        expect((yield* send('/status')).status).toBe(200);
      }),
    );
  });

  it.effect('stops Wisp when the Rust host asks', () =>
    Effect.gen(function* () {
      expect(yield* send('/stop', { body: {} })).toEqual(ok);
      expect(yield* takeCalls).toEqual(['stop']);
    }),
  );
});

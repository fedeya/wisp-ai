import { characterLabel } from '@wisp/protocol/character-key';
import {
  ConfigProvider,
  Context,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FileSystem,
  Latch,
  Layer,
  Option,
  Redacted,
  Scope,
  Stream,
} from 'effect';
import { Headers as HttpHeaders, HttpClientRequest, HttpClientResponse } from 'effect/http';
import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import { releaseRuntimeResource, RuntimeResources } from './runtime-resources.ts';
import * as UsageTelemetry from './telemetry/index.ts';
import { ModelFailures } from './models/model-failures.ts';
import * as RoutineScheduler from './routines/scheduler.ts';
import { createPacketReceiver } from './game/packet-receiver.ts';
import { createCharacterAdoption } from './chat/character-adoption.ts';
import * as CharacterKeys from './chat/character-keys.ts';
import * as SessionState from './session/index.ts';
import type { Status } from '@wisp/protocol/desktop';
import {
  DesktopHost,
  desktopMiddlewareLayer,
  desktopServerLayer,
  desktopTokenLayer,
} from './http/desktop.ts';
import { authHandlers } from './auth/api.ts';
import { AccountOperations } from './auth/accounts.ts';
import { connectionHandlers, modelHandlers } from './models/api.ts';
import { searchHandlers } from './integrations/search/api.ts';
import { mcpHandlers } from './integrations/mcp/api.ts';
import { panelHandlers } from './panels/api.ts';
import { routineHandlers } from './routines/api.ts';
import { SimulationCharacter, simulatorHandlers } from './integrations/simulation/api.ts';
import { addonHandlers, appUpdateHandlers, GameControl } from './game/api.ts';
import { featureHandlers } from './features/api.ts';
import { createAgentHandler } from './agent/agent-server.ts';
import * as WowBridge from '@wisp/wow-bridge';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createTransportConnection } from './game/transport-connection.ts';
import type { TransportConnection } from './game/transport-connection.ts';
import * as Chats from './chat/repo.ts';
import { applicationDatabaseFile } from '@wisp/db/application-file';
import * as Turns from './turns/index.ts';
import { errorMessage, HostOperationError } from './errors.ts';
import { bridgeLogging } from './logger.ts';
import * as MemoryRepository from './memory/repo.ts';
import * as AgentMemoryAccess from './memory/agent-access.ts';
import * as Sql from '@wisp/db/sql-database';
import * as ProductImport from './migrations/product-json.ts';
import * as Capabilities from './capabilities/index.ts';
import { createMcpCapabilities, McpCapabilities } from './integrations/mcp/mcp-capabilities.ts';
import { PUBLISH_MIN_INTERVAL_MS } from './game/publish-scheduler.ts';
import * as SnapshotPublisher from './game/snapshot-publisher.ts';
import * as Panels from './panels/repo.ts';
import * as McpManager from '@wisp/agent/mcp-manager';
import * as ServerMcp from './integrations/mcp/manager.ts';
import * as SecretVault from './platform/secret-vault.ts';
import { listenOnLoopback } from './loopback-server.ts';
import * as Routines from './routines/repo.ts';
import * as ModelConnections from './models/connections.ts';
import * as ModelCatalog from './models/catalog.ts';
import { resolveDefaultModel } from './chat/chat-model.ts';
import { createAccountOperations } from './account-operations.ts';
import * as WebSearch from './integrations/search/index.ts';
import * as ChatGPTAuth from './auth/index.ts';
import * as Settings from './settings/index.ts';
import * as TheWoWDB from './integrations/thewowdb/index.ts';
import * as HttpClient from './platform/http-client.ts';
import * as Simulation from './integrations/simulation/simulator.ts';
import * as AppConfig from './platform/config.ts';
import * as AppVersion from './platform/app-version.ts';
import { addonVersionFromToc } from './game/addon-version.ts';
import * as Features from './features/index.ts';
import { setAgentHost } from '@wisp/agent/agent-host';
import * as Agent from '@wisp/agent/engine';
import * as AgentConfig from '@wisp/agent/agent-config';
import * as AgentCapabilities from '@wisp/agent/capabilities';
import * as AgentMcp from '@wisp/agent/mcp-tools';
import * as Game from '@wisp/agent/game-access';
import * as Memory from '@wisp/agent/memory';
import * as AgentGameAccess from './game/agent-game-access.ts';
import * as AgentTitle from '@wisp/agent/contract/conversation-title';
import * as AgentDatabase from '@wisp/agent/contract/database';
import * as AgentPanels from '@wisp/agent/contract/panels';
import * as AgentPresentation from '@wisp/agent/contract/reply-presentation';
import * as AgentRoutines from '@wisp/agent/contract/routines';
import * as AgentSimulation from '@wisp/agent/contract/simulation';
import * as AgentWebSearch from '@wisp/agent/contract/web-search';
import * as TitleAccess from './chat/agent-access.ts';
import * as PanelsAccess from './panels/agent-access.ts';
import * as RoutinesAccess from './routines/agent-access.ts';
import * as SimulationAccess from './integrations/simulation/agent-access.ts';

const wowPlatform = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const appVersion = AppVersion.layer.pipe(Layer.provide([AppConfig.layer, wowPlatform]));
// One Settings for the server and the services that save to it.
const settingsLayer = Settings.layer.pipe(
  Layer.provide([AppConfig.layer, wowPlatform, NodeCrypto.layerSecureRandom]),
);
const featuresLayer = Features.layer.pipe(
  Layer.provide([AppConfig.layer, appVersion, settingsLayer, NodeCrypto.layerSecureRandom]),
);
// One CapabilitySettings for the server and the integration state it records.
const capabilitySettingsLayer = Capabilities.settingsLayer.pipe(
  Layer.provide([AppConfig.layer, wowPlatform, featuresLayer, NodeCrypto.layerSecureRandom]),
);
// One ChatGPTAuth for the server and the services that sign requests with it.
const chatGPTAuth = ChatGPTAuth.layer.pipe(
  Layer.provide([
    AppConfig.layer,
    wowPlatform,
    HttpClient.layer,
    NodeCrypto.layerDigest,
    NodeCrypto.layerSecureRandom,
    NodeCrypto.layerSignature,
  ]),
);
// One ModelConnections for the server and the catalog loaded from it.
// The application database: one connection that every repository on it shares.
const sqlLayer = Layer.unwrap(
  Effect.gen(function* () {
    const { paths } = yield* AppConfig.AppConfig;
    // The runtime folder keeps the mode it gets as before; only the database in it is private.
    yield* (yield* FileSystem.FileSystem).makeDirectory(paths.runtime, { recursive: true });
    return Sql.layer(applicationDatabaseFile(paths.runtime));
  }),
).pipe(Layer.provide([AppConfig.layer, wowPlatform]));
// The repositories run the legacy JSON import before they use their tables.
const productImportLayer = ProductImport.layer.pipe(
  Layer.provide([sqlLayer, wowPlatform, NodeCrypto.layerSecureRandom]),
);
const modelConnectionsLayer = ModelConnections.layer.pipe(
  Layer.provide([
    AppConfig.layer,
    wowPlatform,
    HttpClient.layer,
    NodeCrypto.layerSecureRandom,
    chatGPTAuth,
  ]),
);

/**
 * The migrated services `makeServer` receives from its caller, on the
 * `SecretVault` the caller provides. Each migrated adapter adds its layer
 * here; `ServerLayer` provides the native vault.
 */
export const ServerServices = Layer.mergeAll(
  AppConfig.layer,
  AgentConfig.layer,
  ServerMcp.layer.pipe(
    Layer.provide([
      AppConfig.layer,
      AgentConfig.layer,
      settingsLayer,
      wowPlatform,
      NodeCrypto.layerSecureRandom,
    ]),
  ),
  wowPlatform,
  Simulation.layer.pipe(
    Layer.provide(NodeChildProcessSpawner.layer.pipe(Layer.provide(wowPlatform))),
    Layer.provide([AppConfig.layer, wowPlatform, NodeCrypto.layerDigest]),
  ),
  TheWoWDB.layer.pipe(Layer.provide(HttpClient.layer)),
  chatGPTAuth,
  WebSearch.layer.pipe(
    Layer.provide([
      AppConfig.layer,
      wowPlatform,
      HttpClient.layer,
      NodeCrypto.layerSecureRandom,
      chatGPTAuth,
    ]),
  ),
  modelConnectionsLayer,
  ModelCatalog.layer.pipe(Layer.provide(modelConnectionsLayer)),
  settingsLayer,
  appVersion,
  featuresLayer,
  UsageTelemetry.layer.pipe(
    Layer.provide([AppConfig.layer, appVersion, wowPlatform, featuresLayer]),
  ),
  capabilitySettingsLayer,
  Capabilities.integrationsLayer.pipe(Layer.provide(capabilitySettingsLayer)),
  SessionState.layer,
  MemoryRepository.layer.pipe(Layer.provide(sqlLayer)),
  CharacterKeys.layer.pipe(Layer.provide(sqlLayer)),
  Routines.layer.pipe(Layer.provide([sqlLayer, productImportLayer, NodeCrypto.layerSecureRandom])),
  Panels.layer.pipe(Layer.provide([sqlLayer, productImportLayer])),
  Turns.agentHistoryLayer.pipe(Layer.provide([sqlLayer, appVersion])),
  Chats.layer().pipe(
    Layer.provide([sqlLayer, wowPlatform, NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
  ),
);

/** The migrated services; `main.ts` and `startServer` provide it. */
export const ServerLayer = ServerServices.pipe(
  Layer.provideMerge(
    SecretVault.layer.pipe(
      Layer.provide(AppConfig.layer),
      Layer.provide(NodeChildProcessSpawner.layer.pipe(Layer.provide(wowPlatform))),
    ),
  ),
);

export interface ServerOptions {
  agentPort?: number;
  desktopPort?: number;
  /**
   * Replaces the environment as the source of the `WISP_*` configuration in
   * `startServer`. Effect callers provide a `ConfigProvider` instead.
   */
  configProvider?: ConfigProvider.ConfigProvider;
}
/**
 * Composition root of the Wisp server: loads stores and settings, wires the
 * in-process agent, the WoW bridge and the HTTP listeners, and returns
 * `{ session, receive }` in the caller's scope.
 *
 * Cleanup is registered on the scope and runs in reverse (LIFO), so
 * the registration order below is the shutdown order read bottom-up. Orderings
 * that matter:
 * - The publish and integration timers and the desktop server stop first,
 *   so nothing new starts.
 * - Pending account work settles before the agent engine closes its MCP
 *   connections.
 * - The agent server closes and the transport disconnects before turns
 *   drain, and turns drain before the publisher stops, chats are flushed and
 *   the database closes (last).
 */
export const makeServer = Effect.fn('Server.make')(
  function* (options: ServerOptions, requestStop: () => void) {
    const context = yield* Effect.context<never>();
    const runFork = Effect.runForkWith(context);
    const runPromise = Effect.runPromiseWith(context);
    // Opens when the scope starts closing (its first finalizer, registered last
    // below) or when the desktop asks Wisp to stop. Everything that starts work
    // checks it, so nothing new begins while resources close.
    const stopping = yield* Latch.make();
    // Opens once, when the agent engine has loaded.
    const engineReady = yield* Latch.make();
    // Migrated: the unmigrated consumers below receive plain values read from it.
    const appConfig = yield* AppConfig.AppConfig;
    const { paths } = appConfig;
    const ROOT = paths.root;
    const { version: bridgeVersion } = yield* AppVersion.AppVersion;
    const expectedAddonVersion = yield* startup(() =>
      readFile(path.join(ROOT, 'addon/WispAI/WispAI.toc'), 'utf8').then(
        addonVersionFromToc,
        () => undefined,
      ),
    );
    const runtime = paths.runtime;
    const simulator = yield* Simulation.Simulator;
    yield* startup(() => mkdir(runtime, { recursive: true }));
    // Adapters for unmigrated consumers, which take Promise interfaces built
    // here from migrated services. Remove each one when its consumers migrate.
    // For the synchronous readers of the settings below.
    const runSync = Effect.runSyncWith(context);
    const settings = yield* Settings.Settings;
    // Rejects with what Node's file system failed with, as the consumers saw before.
    const saveSettings = (patch: Partial<Settings.SettingsValues>) =>
      runPromise(
        settings.update(patch).pipe(
          Effect.asVoid,
          Effect.catchTag('PlatformError', (error) => Effect.fail(error.cause ?? error)),
        ),
      );
    const chatgpt = yield* ChatGPTAuth.ChatGPTAuth;
    const auth = promiseChatGPTAuth(chatgpt, context);
    const modelConnections = yield* ModelConnections.ModelConnections;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    // For the agent server.
    const connections = promiseModelConnections(modelConnections, context);
    // For the synchronous readers: the desktop status.
    const connectionReads = {
      list: () => runSync(modelConnections.list),
      connected: (model: string) => runSync(modelConnections.connected(model)),
    };
    const telemetry = yield* UsageTelemetry.UsageTelemetry;
    const features = yield* Features.Features;
    const capabilitySettings = yield* Capabilities.CapabilitySettings;
    const integrationState = yield* Capabilities.IntegrationState;
    // For the synchronous readers of the capabilities: the agent server, the
    // agent's game access and the status and snapshot.
    const capabilityReads = {
      enabled: (id: string) => runSync(capabilitySettings.enabled(id)),
      snapshot: () => runSync(capabilitySettings.snapshot),
    };
    const sessionState = yield* SessionState.SessionState;
    // For the synchronous readers of the session: the agent server, the
    // agent's game access and memory reads, chat persistence and the status.
    const session = () => runSync(sessionState.get);
    // For the unmigrated consumers that check whether Wisp is stopping.
    const isStopping = () => stopping.isOpen();
    // End of adapters.
    const agentHistory = yield* Turns.AgentHistory;
    // Migrated: its connections close with `ServerLayer`, after everything here.
    const mcpManager = yield* McpManager.Service;
    yield* mcpManager.load();
    const modelFailures = new ModelFailures();
    const webSearch = yield* WebSearch.WebSearch;
    yield* Effect.addFinalizer(() => chatgpt.cancel);
    const memoryRepository = yield* MemoryRepository.MemoryRepository;
    const memorySnapshot = Effect.fn('Memory.snapshot')(function* (identity: string | undefined) {
      const preferences = yield* memoryRepository.read({
        slot: 'preferences',
        owner: 'local-player',
      });
      const character = identity
        ? yield* memoryRepository.read({ slot: 'character', owner: identity })
        : [];
      return {
        status: 'available',
        entries: [
          ...preferences.map((entry) => ({ ...entry, slot: 'preferences' })),
          ...character.map((entry) => ({ ...entry, slot: 'character' })),
        ],
      };
    });
    const panelRepository = yield* Panels.PanelRepository;
    const routineRepository = yield* Routines.RoutineRepository;
    const simulatorAvailable = yield* simulator.available;
    yield* capabilitySettings.setAvailability({
      'integration:wowsims': {
        available: simulatorAvailable,
        status: simulatorAvailable ? 'ready' : 'missing',
        reason: 'Experimental local mage engine, levels 1–60.',
      },
    });
    const mcpCapabilities = createMcpCapabilities(mcpManager, capabilitySettings);
    yield* mcpCapabilities.refreshCatalog;
    yield* mcpCapabilities.applySavedSettings();
    yield* capabilitySettings.publish;
    const chatRepository = yield* Chats.ChatRepository;
    const loadedChats = yield* chatRepository.load;
    yield* sessionState.update((state) => ({ ...state, chats: loadedChats }));
    // The last save, once the turns have drained; a failure is a cleanup failure.
    yield* Effect.addFinalizer(() =>
      sessionState.get.pipe(
        Effect.flatMap(({ chats }) => chatRepository.save(chats)),
        Effect.orDie,
      ),
    );
    // Each burst of session changes schedules the debounced save of the chats
    // as they are when it runs.
    yield* sessionState.changes.pipe(
      Stream.runForEachArray(() =>
        isStopping()
          ? Effect.void
          : chatRepository.schedule(Effect.map(sessionState.get, ({ chats }) => chats)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    const refreshModelCatalog = () => {
      runFork(modelCatalog.refresh);
    };
    // The default follows the providers the player connected, not one vendor's model.
    const defaultModel = () =>
      resolveDefaultModel(runSync(settings.get).model, session().modelCatalog);
    const accounts = createAccountOperations({
      isStopping,
      hasActiveTurn: () => session().chats.some((c) => c.status === 'working'),
      afterOperation: refreshModelCatalog,
    });
    // The app update the desktop last reported; the desktop resends it after a restart.
    let appUpdateVersion: string | null = null;
    const publisher = yield* SnapshotPublisher.make({
      transport: Effect.sync(() => Option.fromNullishOr(transport.current())),
      // A routine read that fails is a defect here, as its throw was before.
      inputs: Effect.gen(function* () {
        const { currentCharacterKey: character, modelCatalog: catalog } = session();
        return {
          connected: engineReady.isOpen(),
          bridgeVersion,
          expectedAddonVersion,
          appUpdateVersion,
          contextWindowTokens: catalog.find((m) => m.slug === defaultModel())?.contextWindow,
          defaultModel: defaultModel(),
          panels: character ? yield* panelRepository.list(character) : [],
          routines: character ? yield* Effect.orDie(routineRepository.list(character)) : [],
          routineRuns: character
            ? yield* Effect.orDie(
                routineRepository.history({
                  characterKey: character,
                  includeSilent: false,
                  limit: 50,
                }),
              )
            : [],
          routinesAllowed: !!character && capabilityReads.enabled('tool:manage_routine'),
          capabilities: capabilityReads.snapshot(),
          features: runSync(features.values),
        };
      }),
      changes: [capabilitySettings.changes, panelRepository.changes, routineRepository.changes],
    });
    // Each catalog a refresh loads is copied into the session. Subscribed
    // before the first refresh starts, so its catalog is not missed.
    yield* modelCatalog.changes.pipe(
      Stream.runForEach(({ models, error }) =>
        sessionState.update((state) => ({
          ...state,
          modelCatalog: [...models],
          modelCatalogError: Option.getOrUndefined(error),
        })),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    if (yield* modelConnections.hasProvider) refreshModelCatalog();
    const bridge = Context.get(
      yield* Layer.build(WowBridge.layer.pipe(Layer.provide(wowPlatform))),
      WowBridge.WowBridge,
    );
    const token = randomBytes(32).toString('hex');
    const memoryAccess = yield* AgentMemoryAccess.make({
      repository: memoryRepository,
      capabilities: capabilitySettings,
      snapshot: memorySnapshot,
    });
    const gameAccess = AgentGameAccess.make({
      getChats: () => session().chats,
      currentTransport: () => session().activeTransport,
      requestGame: (call) => transport.request(call),
      capabilitySettings: capabilityReads,
      mcpManager,
    });
    // The agent changed routines or panels the addon snapshot shows.
    const changed = { invalidate: Effect.suspend(() => publisher.invalidate) };
    const agentConfig = Agent.EngineConfig.of({
      origin: () => agentOrigin,
      token,
    });
    // What the agent's tools ask of the server, besides the game and memory.
    const agentPorts = Context.make(AgentPanels.Service, yield* PanelsAccess.make(changed)).pipe(
      Context.add(AgentRoutines.Service, yield* RoutinesAccess.make(changed)),
      Context.add(AgentTitle.Service, yield* TitleAccess.make()),
      Context.add(AgentDatabase.Service, yield* TheWoWDB.makeAgentAccess()),
      Context.add(
        AgentWebSearch.Service,
        yield* WebSearch.makeAgentAccess({ defaultModel: Effect.sync(defaultModel) }),
      ),
      Context.add(
        AgentSimulation.Service,
        yield* SimulationAccess.make({
          readCharacter: (chat) => readCharacter(chat).pipe(Effect.mapError((e) => e.cause)),
        }),
      ),
      Context.add(
        AgentPresentation.Service,
        // The turn runner starts the engine's turns, so it is made after the engine.
        yield* Turns.makeAgentPresentation((chat, callId, presentation) =>
          turns.present(chat, callId, presentation),
        ),
      ),
    );
    const agentMcp = AgentMcp.layerWithPolicy({
      allowed: (server, tool) =>
        capabilityReads.enabled('mcp:' + server) &&
        (!tool || capabilityReads.enabled('mcp_tool:' + server + ':' + tool)),
      readOnly: (agentSession) =>
        session().chats.some(
          (chat) =>
            chat.agentSession === agentSession && chat.proactive && chat.status === 'working',
        ),
    });
    const agentLayer = Agent.layer.pipe(
      Layer.provide(agentMcp),
      Layer.provide(Layer.succeed(McpManager.Service, mcpManager)),
      Layer.provide(AgentCapabilities.layerFromFile(() => capabilitySettings.agentFile)),
      Layer.provide(NodeFileSystem.layer),
      // The agent runs in process; its model history lives next to the chats.
      Layer.provide(
        Agent.SessionHistory.layer.pipe(
          Layer.provide(Turns.historyStoreLayer),
          Layer.provide(Layer.succeed(Turns.AgentHistory, agentHistory)),
        ),
      ),
      Layer.provide(Layer.succeed(Agent.EngineConfig, agentConfig)),
      Layer.provide(Layer.succeed(AgentConfig.AgentConfig, yield* AgentConfig.AgentConfig)),
      Layer.provide(Layer.succeed(Game.Service, gameAccess)),
      Layer.provide(Layer.succeed(Memory.Service, memoryAccess)),
      Layer.provide(Layer.succeedContext(agentPorts)),
      Layer.provideMerge(bridgeLogging),
      // Turns run in the engine's own runtime: give it the server's configuration so
      // its environment reads match what the MCP manager saw when it was tested.
      Layer.provideMerge(ConfigProvider.layer(yield* ConfigProvider.ConfigProvider)),
    );
    const engine = Agent.make(agentLayer);
    const readCharacter = Effect.fn('Server.readSimulationCharacter')(function* (chat: string) {
      const { activeTransport } = session();
      if (!activeTransport || !capabilityReads.enabled('tool:query_character')) {
        return yield* hostFailure(Error('Connect WoW and enable Character readings first.'));
      }
      return yield* transport
        .request({
          chat,
          session: activeTransport,
          operation: { kind: 'read', sections: ['character', 'talents', 'spells', 'gear'] },
        })
        .pipe(Effect.mapError(hostFailure));
    });
    // A saved override changed a flag: the agent reads it on its next turn, the
    // addon on its next snapshot and the desktop on its next status poll. The
    // capabilities read the flags from `Features`, so they only need publishing.
    const featuresChanged = capabilitySettings.publish.pipe(
      Effect.catch((error) =>
        Effect.logWarning('Feature flags could not reach the agent').pipe(
          Effect.annotateLogs({ event: 'features.publish_failed', error: errorMessage(error) }),
        ),
      ),
      Effect.andThen(publisher.invalidate),
    );
    // Subscribed before this returns, so no saved override is missed.
    yield* features.changes.pipe(
      Stream.runForEach(() => featuresChanged),
      Effect.forkScoped({ startImmediately: true }),
    );
    // Closing interrupts the turns still running and waits for them and for the
    // titles being generated, before the publisher stops and the chats flush.
    const turns = yield* Turns.make({
      engine,
      ready: engineReady,
      stopping,
      defaultModel: Effect.sync(defaultModel),
      accountBusy: Effect.sync(accounts.busy),
      modelFailures,
      // Tools of the MCP connections the player added stay generic.
      isCustomMcpConnection: (name) =>
        runSync(mcpManager.list()).some((server) => server.name === name.replace(/-/g, '_')),
    }).pipe(
      // A reply's first text and presentation progress skip the coalescing window.
      Effect.provideService(
        Turns.ReplyPublisher,
        Turns.ReplyPublisher.of({ publishNow: publisher.flush }),
      ),
    );
    // Closing stops the ticks once a routine that is running has finished.
    yield* RoutineScheduler.start().pipe(Effect.provideService(Turns.TurnRunner, turns));
    const adoptCharacter = yield* createCharacterAdoption({ panels: panelRepository });
    const receivePacket = yield* createPacketReceiver({
      telemetry,
      engine,
      request: (call) => transport.request(call),
      integrationState,
      capabilitySettings,
      models: modelConnections,
      routineRepository,
      panelRepository,
      memoryRepository,
      catalog: modelCatalog,
      setCapability: mcpCapabilities.setCapability,
      memorySnapshot,
      turns,
      adoptCharacter,
      runtime,
      snapshot: publisher,
    });
    const observeGameConnection = Effect.suspend(() =>
      Effect.flatMap(transport.gameConnected, (connected) =>
        telemetry.gameConnectionProgress({
          connected,
          hasReadySnapshot: transport.current()?.status().readyPublished ?? false,
        }),
      ),
    );
    const receive = Effect.fnUntraced(function* (packet: Parameters<typeof receivePacket>[0]) {
      const previousSession = (yield* sessionState.get).activeTransport;
      yield* observeGameConnection;
      yield* receivePacket(packet);
      if ((yield* sessionState.get).activeTransport !== previousSession) {
        yield* telemetry.gameConnectionStarted;
      }
    });
    const transport: TransportConnection = yield* createTransportConnection({
      bridge,
      integrationState,
      capabilitySettings,
      receive,
      saveWow: (wow) => saveSettings({ wow }),
      isStopping,
    }).pipe(Effect.provide(wowPlatform));
    yield* Effect.addFinalizer(() => transport.serialize(transport.disconnect));
    const server = createServer(
      yield* createAgentHandler({
        modelFailures,
        token,
        auth,
        connections,
        webSearch,
        capabilitySettings: capabilityReads,
        getChats: () => session().chats,
      }),
    );
    yield* releaseRuntimeResource(() => closeServer(server));
    yield* releaseRuntimeResource(() => engine.close());
    const agentPort = yield* startup(() => listenOnLoopback(server, options.agentPort ?? 43187));
    const agentOrigin = 'http://127.0.0.1:' + agentPort;
    yield* startup(() => writeFile(path.join(runtime, 'bridge.pid'), String(process.pid)));
    setAgentHost({ origin: agentOrigin, token });
    yield* releaseRuntimeResource(() => accounts.drain());
    const fs = yield* FileSystem.FileSystem;
    yield* Effect.all(
      [
        AppConfig.retireLegacyEngine(paths.legacyEngine),
        fs.remove(path.join(runtime, 'eve.log'), { force: true }),
      ],
      { concurrency: 'unbounded', discard: true },
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not remove the old Eve engine folder').pipe(
          Effect.annotateLogs({
            event: 'agent.legacy_engine_cleanup_failed',
            error: errorMessage(error),
          }),
        ),
      ),
      Effect.forkDetach,
    );
    // Histories no conversation refers to belong to deleted chats or reset sessions.
    yield* agentHistory.prune.pipe(
      Effect.catch((error) =>
        Effect.logWarning('Could not prune agent history').pipe(
          Effect.annotateLogs({
            event: 'agent.history_prune_failed',
            error: errorMessage(error),
          }),
        ),
      ),
    );
    const engineStartup = engine.preload().then(
      () => {
        runFork(engineReady.open.pipe(Effect.andThen(publisher.invalidate)));
      },
      (error: unknown) =>
        runFork(
          Effect.logError('Agent failed to load').pipe(
            Effect.annotateLogs({ event: 'agent.preload_failed', error: errorMessage(error) }),
          ),
        ),
    );
    const characterKeys = yield* CharacterKeys.CharacterKeys;
    const desktopStatus = Effect.gen(function* () {
      const characters = yield* characterKeys.names;
      const search = yield* webSearch.state;
      const status: Status = {
        ready: engineReady.isOpen(),
        gameConnected: yield* transport.gameConnected,
        auth: auth.state(),
        connections: connectionReads.list(),
        modelConnected: connectionReads.connected(defaultModel()),
        search,
        model: defaultModel(),
        activeTurns: session().chats.filter((c) => c.status === 'working').length,
        integrations: capabilityReads.snapshot(),
        mcps: (yield* mcpManager.list()).map((s) => ({
          ...s,
          enabled: s.enabled && capabilityReads.enabled('mcp:' + s.name),
        })),
        panels: (yield* panelRepository.all).map((p) => ({
          ...p,
          character: characterLabel(p.characterKey, characters, ' - '),
        })),
        routines: yield* routineRepository.list(),
        routineRuns: yield* routineRepository.history({ includeSilent: false, limit: 200 }),
        characters,
        appUpdate: appUpdateVersion,
        features: yield* features.state,
      };
      return status;
    });
    // The stop the desktop asked for, once its response has had time to leave.
    const stopRequest = yield* FiberHandle.make();
    // Adapters for the Desktop API's ports, built here from what is not a
    // service yet. Remove each one when what it adapts migrates.
    const desktopPorts = Layer.mergeAll(
      Layer.succeed(
        AccountOperations,
        AccountOperations.of({
          run: <A, E, R>(operation: Effect.Effect<A, E, R>) =>
            Effect.contextWith((context: Context.Context<R>) =>
              Effect.tryPromise({
                try: () => accounts.run(() => Effect.runPromiseExitWith(context)(operation)),
                catch: hostFailure,
              }),
            ).pipe(Effect.flatten),
          saveModel: (model) =>
            Effect.gen(function* () {
              if (isStopping()) return yield* Effect.fail(Error('Wisp is stopping.'));
              yield* settings.update({ model });
            }).pipe(
              // Fails with what Node's file system failed with, as `saveSettings` does.
              Effect.catchTag('PlatformError', (error) => Effect.fail(error.cause ?? error)),
              Effect.mapError(hostFailure),
            ),
        }),
      ),
      Layer.succeed(
        GameControl,
        GameControl.of({
          setAppUpdate: (version) =>
            Effect.sync(() => {
              appUpdateVersion = version;
            }),
          setWowTransport: (input) =>
            transport
              .serialize(
                Effect.gen(function* () {
                  if (isStopping()) return yield* Effect.fail(Error('Wisp is stopping.'));
                  if (input.action === 'pause') {
                    if ((yield* sessionState.get).chats.some((chat) => chat.status === 'working')) {
                      return yield* Effect.fail(
                        Error('Wait for the active turn before installing the addon.'),
                      );
                    }
                    yield* transport.disconnect;
                  } else {
                    yield* transport.connect(
                      input.wow ?? (yield* settings.get).wow,
                      input.wow !== undefined,
                    );
                  }
                }),
              )
              .pipe(Effect.mapError(hostFailure)),
        }),
      ),
      Layer.succeed(
        SimulationCharacter,
        SimulationCharacter.of({
          read: readCharacter('desktop-simulation'),
        }),
      ),
      Layer.succeed(
        DesktopHost,
        DesktopHost.of({
          status: desktopStatus.pipe(Effect.mapError(hostFailure)),
          requestStop: stopping.open.pipe(
            // Let the desktop response reach the caller before we close its listener.
            Effect.andThen(
              FiberHandle.run(
                stopRequest,
                Effect.sleep('200 millis').pipe(Effect.andThen(Effect.sync(requestStop))),
                { onlyIfMissing: true },
              ),
            ),
            Effect.asVoid,
          ),
        }),
      ),
      Layer.succeed(McpCapabilities, mcpCapabilities),
      Layer.succeed(SnapshotPublisher.SnapshotPublisher, publisher),
    );
    // End of adapters.
    // Stops with the scope, before the work it serves.
    yield* Layer.build(
      desktopServerLayer({ runtime, port: options.desktopPort ?? 43190 }).pipe(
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
        Layer.provide([desktopPorts, NodeCrypto.layerSecureRandom]),
      ),
    );
    const transportStartup = yield* (
      appConfig.deferWowTransport
        ? Effect.void
        : transport.serialize(transport.connect((yield* settings.get).wow)).pipe(
            Effect.catchDefect((error) => Effect.fail(error)),
            Effect.catch((error) => Effect.sync(() => transport.logError(error))),
          )
    ).pipe(Effect.forkChild());
    // A report that stopped counting changes what the addon and the desktop see.
    yield* integrationState.healthChecks.pipe(
      Stream.runForEach(() => publisher.invalidate),
      Effect.forkScoped,
    );
    // Snapshots publish from the session's changes; this tick only polls what
    // has no event: whether the addon acknowledged a snapshot.
    const publish = setInterval(() => {
      runFork(observeGameConnection);
    }, PUBLISH_MIN_INTERVAL_MS);
    yield* Effect.logInfo('Wisp started').pipe(
      Effect.annotateLogs({
        event: 'bridge.started',
        version: bridgeVersion,
        channel: features.channel,
      }),
    );
    yield* releaseRuntimeResource(() => clearInterval(publish));
    // The scope starts closing: prevent new work before draining resources.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* stopping.open;
        yield* FiberHandle.clear(stopRequest);
        yield* Effect.forEach((yield* sessionState.get).chats, turns.interrupt, {
          discard: true,
        });
      }),
    );
    yield* startup(() => engineStartup);
    yield* Fiber.join(transportStartup);
    return {
      session: sessionState,
      /** The ports the server gives the in-process agent's tools. */
      agentPorts,
      receive: (packet: Parameters<typeof receive>[0]) => runPromise(receive(packet)),
    };
  },
  // The existing Promise-based acquisitions cannot be interrupted safely.
  Effect.uninterruptible,
  Effect.catchDefect((error) => Effect.fail(error)),
);

/** For the Desktop API's ports: work that failed outside Effect, as it failed. */
const hostFailure = (cause: unknown) => new HostOperationError({ cause });

function startup<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (error) => error });
}

// Adapter for unmigrated consumers: `makeServer` and the eval bridge build it.
// Remove it when the consumers of `PromiseChatGPTAuth` migrate.
/**
 * Runs `ChatGPTAuth` with `context` behind the Promise interface its
 * unmigrated consumers take. Their checks see the rejections they saw before:
 * a `ChatGPTAuthError` or vault error as is, a failed request as what `fetch`
 * failed with, and an aborted `authorized` call as its signal's reason.
 */
export function promiseChatGPTAuth(
  auth: ChatGPTAuth.ChatGPTAuth['Service'],
  context: Context.Context<never>,
): ChatGPTAuth.PromiseChatGPTAuth {
  const runPromise = Effect.runPromiseWith(context);
  const runSync = Effect.runSyncWith(context);
  const run = <A>(
    effect: Effect.Effect<
      A,
      ChatGPTAuth.ChatGPTAuthError | ChatGPTAuth.ChatGPTRequestError | SecretVault.SecretVaultError
    >,
  ) =>
    runPromise(
      effect.pipe(Effect.catchTag('ChatGPTRequestError', (error) => Effect.fail(error.cause))),
    );
  const authorized = (url: string, init: ChatGPTAuth.ChatGPTRequestInit) => {
    const base = HttpClientRequest.make(init.method)(url, { headers: init.headers });
    const request =
      init.body === undefined
        ? base
        : HttpClientRequest.bodyText(
            base,
            init.body,
            new Headers(init.headers).get('content-type') ?? undefined,
          );
    return promiseResponse(
      auth
        .authorized(request)
        .pipe(Effect.catchTag('ChatGPTRequestError', (error) => Effect.fail(error.cause))),
      init.signal,
      context,
    );
  };
  return {
    state: () => runSync(auth.state),
    get pending() {
      return runSync(auth.state).status === 'authorizing';
    },
    beginSignIn: (profileId, newAccount) => run(auth.beginSignIn({ profileId, newAccount })),
    cancel: () => runPromise(auth.cancel),
    select: (id) => run(auth.select(id)),
    accessToken: () => run(auth.accessToken.pipe(Effect.map(Redacted.value))),
    disconnect: () => run(auth.disconnect),
    models: () => run(auth.models),
    authorized,
  };
}

/** Rejects like `fetch`: with the signal's reason once it aborted, else with `error`. */
const rejectLikeFetch = (signal: AbortSignal | undefined) => (error: unknown) => {
  throw signal?.aborted ? signal.reason : error;
};

/**
 * Runs `effect` with `context` as a fetch-like call: the response body stays
 * open in the effect's scope until it ends or `signal` aborts, and like a
 * fetch body it fails with the signal's reason when the signal aborts.
 */
function promiseResponse<E>(
  effect: Effect.Effect<HttpClientResponse.HttpClientResponse, E, Scope.Scope>,
  signal: AbortSignal | undefined,
  context: Context.Context<never>,
): Promise<Response> {
  const runFork = Effect.runForkWith(context);
  return Effect.runPromiseWith(context)(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const release = () => {
        runFork(Scope.close(scope, Exit.void));
      };
      signal?.addEventListener('abort', release, { once: true });
      const response = yield* effect.pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      const web = Option.getOrElse(
        HttpClientResponse.toWeb(response),
        () =>
          new Response(Stream.toReadableStream(response.stream), {
            status: response.status,
            headers: response.headers,
          }),
      );
      if (!web.body) {
        release();
        return web;
      }
      const body = web.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({ flush: release }),
        signal ? { signal } : {},
      );
      return new Response(body, web);
    }),
    { signal },
  ).catch(rejectLikeFetch(signal));
}

/**
 * Runs `ModelConnections` with `context` behind the Promise interface its
 * unmigrated consumers take. They see the rejections they saw before: Wisp's
 * and the provider's refusals, ChatGPT and vault errors as they are, a failed
 * request as what `fetch` or the AI SDK failed with, and an aborted call as
 * its signal's reason.
 */
export function promiseModelConnections(
  connections: ModelConnections.ModelConnections['Service'],
  context: Context.Context<never>,
): ModelConnections.PromiseModelConnections {
  const runPromise = Effect.runPromiseWith(context);
  return {
    models: () =>
      runPromise(
        connections.models.pipe(
          Effect.catchTag('ChatGPTRequestError', (error) => Effect.fail(error.cause)),
        ),
      ),
    prepare: (model) => runPromise(connections.prepare(model)),
    complete: (model, instructions, text, signal) =>
      runPromise(
        connections.complete(model, instructions, text).pipe(
          Effect.catchTags({
            ChatGPTRequestError: (error) => Effect.fail(error.cause),
            ModelRequestError: (error) => Effect.fail(error.cause),
          }),
        ),
        { signal },
      ).catch(rejectLikeFetch(signal)),
    selection: (model) =>
      runPromise(connections.selection(model).pipe(Effect.map(Option.getOrElse(() => ({}))))),
    forward: (id, suffix, body, headers, signal) =>
      promiseResponse(
        connections
          .forward({ connection: id, path: suffix, body, headers: HttpHeaders.fromInput(headers) })
          .pipe(Effect.catchTag('ModelRequestError', (error) => Effect.fail(error.cause))),
        signal,
        context,
      ),
  };
}
// End of adapter.

export function startServer(options: ServerOptions = {}) {
  const server = startServerEffect(Layer.merge(ServerLayer, bridgeLogging), options);
  return Effect.runPromise(
    options.configProvider
      ? server.pipe(Effect.provideService(ConfigProvider.ConfigProvider, options.configProvider))
      : server,
  );
}

/**
 * Starts the server on `services` until `stop` is called. The services are
 * built in the server's scope, so they close after it, the database last.
 */
export const startServerEffect = Effect.fnUntraced(function* <ROut, E>(
  services: Layer.Layer<ROut, E>,
  options: ServerOptions = {},
) {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const resources = new RuntimeResources();
  const stop = () => resources.close();
  const start = (context: Context.Context<ROut>) =>
    makeServer(options, () => {
      void stop().catch((error: unknown) =>
        runFork(
          Effect.logError('Bridge shutdown failed').pipe(
            Effect.annotateLogs({ event: 'bridge.shutdown_failed', error: errorMessage(error) }),
          ),
        ),
      );
    }).pipe(Effect.provide(context));
  const server = yield* Layer.build(services).pipe(
    Effect.flatMap(start),
    Scope.provide(resources.scope),
    Effect.onExit((exit) =>
      Exit.isFailure(exit)
        ? startup(() => resources.close(exit)).pipe(
            Effect.catch((error) =>
              Effect.logError('Bridge cleanup failed').pipe(
                Effect.annotateLogs({ event: 'bridge.cleanup_failed', error: errorMessage(error) }),
              ),
            ),
          )
        : Effect.void,
    ),
  );
  return { ...server, stop };
});

function closeServer(server: import('node:http').Server) {
  return new Promise<void>((resolve, reject) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

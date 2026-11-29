import {
  ConfigProvider,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FileSystem,
  Layer,
  Path,
  Scope,
} from 'effect';
import type { Context } from 'effect';
import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import { RuntimeResources } from './runtime-resources.ts';
import * as UsageTelemetry from './telemetry/index.ts';
import * as RoutineScheduler from './routines/scheduler.ts';
import * as Models from '#/models';
import * as Game from '#/game';
import * as SessionState from './session/index.ts';
import { desktopMiddlewareLayer, desktopServerLayer, desktopTokenLayer } from './http/desktop.ts';
import * as DesktopStatus from './http/status.ts';
import { authHandlers } from './auth/api.ts';
import { searchHandlers } from './integrations/search/api.ts';
import * as Mcp from '#/integrations/mcp';
import { panelHandlers } from './panels/api.ts';
import { routineHandlers } from './routines/api.ts';
import { simulatorHandlers } from './integrations/simulation/api.ts';
import * as SimulationCharacter from './integrations/simulation/character.ts';
import { featureHandlers } from './features/api.ts';
import * as WowBridge from '@wisp/wow-bridge';
import * as Chats from '#/chat';
import { applicationDatabaseFile } from '@wisp/db/application-file';
import * as Turns from './turns/index.ts';
import { errorMessage } from '#/platform/errors';
import { serverLogging } from '#/platform/logger';
import * as MemoryRepository from './memory/repo.ts';
import * as AgentMemoryAccess from './memory/agent-access.ts';
import * as Sql from '@wisp/db/sql-database';
import * as ProductImport from './migrations/product-json.ts';
import * as Capabilities from './capabilities/index.ts';
import * as Panels from './panels/repo.ts';
import * as SecretVault from './platform/secret-vault.ts';
import * as Routines from './routines/repo.ts';
import * as WebSearch from './integrations/search/index.ts';
import * as ChatGPTAuth from './auth/index.ts';
import * as Settings from './settings/index.ts';
import * as TheWoWDB from './integrations/thewowdb/index.ts';
import * as HttpClient from './platform/http-client.ts';
import * as Simulation from './integrations/simulation/simulator.ts';
import * as AppConfig from './platform/config.ts';
import * as AppVersion from './platform/app-version.ts';
import * as Lifecycle from '#/platform/lifecycle';
import * as Features from './features/index.ts';
import { AgentConfig } from '@wisp/agent/config';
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
// One ModelConnections for the server and the catalog loaded from it.
const modelConnectionsLayer = Models.connectionsLayer.pipe(
  Layer.provide([
    AppConfig.layer,
    wowPlatform,
    HttpClient.layer,
    NodeCrypto.layerSecureRandom,
    chatGPTAuth,
  ]),
);
const modelCatalogLayer = Models.catalogLayer.pipe(Layer.provide(modelConnectionsLayer));
const accountsLayer = ChatGPTAuth.accountsLayer.pipe(
  Layer.provide([Lifecycle.layer, SessionState.layer, settingsLayer]),
);

/**
 * The services every domain layer below builds on, on the `SecretVault` the
 * caller provides.
 */
const services = Layer.mergeAll(
  AppConfig.layer,
  AgentConfig.layer,
  Mcp.layer.pipe(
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
  modelCatalogLayer,
  Lifecycle.layer,
  accountsLayer,
  Models.sessionCatalogLayer.pipe(
    Layer.provide([accountsLayer, SessionState.layer, modelCatalogLayer, modelConnectionsLayer]),
  ),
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
  Chats.characterKeysLayer.pipe(Layer.provide(sqlLayer)),
  Routines.layer.pipe(Layer.provide([sqlLayer, productImportLayer, NodeCrypto.layerSecureRandom])),
  Panels.layer.pipe(Layer.provide([sqlLayer, productImportLayer])),
  Turns.agentHistoryLayer.pipe(Layer.provide([sqlLayer, appVersion])),
  Chats.chatRepositoryLayer().pipe(
    Layer.provide([sqlLayer, wowPlatform, NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
  ),
);

// The domain layers on those services. Each dependency below is one the
// shutdown order needs as well: a layer closes before the layers it was
// given, so the turns drain before the publisher stops and the chats flush.
// The chats load before anything that reads them, and their last save runs
// once the turns and the publisher have stopped.
const chats = Chats.persistenceLayer;
// The MCP servers are loaded and the capabilities published, the simulator's
// availability included, before the engine starts loading.
const mcpCapabilities = Mcp.capabilitiesLayer.pipe(
  Layer.provide(SimulationCharacter.availabilityLayer),
);
// It publishes the capabilities again when a flag changes, after their first publish.
const publisher = Game.publisherLayer.pipe(
  Layer.provide([
    chats,
    mcpCapabilities,
    Game.connectionLayer,
    Turns.readyLayer,
    Game.appUpdateLayer,
  ]),
);
const simulationCharacter = SimulationCharacter.layer.pipe(Layer.provide(Game.connectionLayer));
/** What the agent's tools ask of the server, besides the reply presentation. */
const agentPorts = Layer.mergeAll(
  Game.agentLayer.pipe(Layer.provide(Game.connectionLayer)),
  AgentMemoryAccess.layer,
  PanelsAccess.layer,
  RoutinesAccess.layer,
  Chats.titleLayer,
  TheWoWDB.agentLayer,
  WebSearch.agentLayer,
  SimulationAccess.layer.pipe(Layer.provide(simulationCharacter)),
  Models.agentLayer.pipe(Layer.provide(Models.latestFailuresLayer)),
);
const turns = Turns.engineLayer.pipe(
  Layer.provide([
    agentPorts,
    Game.replyPublisherLayer.pipe(Layer.provide(publisher)),
    Turns.readyLayer,
    Models.latestFailuresLayer,
    chats,
    mcpCapabilities,
  ]),
);
const packets = Game.packetsLayer.pipe(
  Layer.provide([turns, publisher, Game.connectionLayer, mcpCapabilities]),
);
// It disconnects first, before the packets and the turns it hands work to stop.
const transport = Game.transportLayer.pipe(
  Layer.provide([packets, Game.connectionLayer, WowBridge.layer.pipe(Layer.provide(wowPlatform))]),
);

/**
 * The services `makeServer` receives from its caller, on the `SecretVault`
 * the caller provides; `ServerLayer` provides the native vault.
 */
export const ServerServices = Layer.mergeAll(
  transport,
  Game.controlLayer.pipe(Layer.provide([transport, Game.appUpdateLayer])),
  // Closing stops the ticks once a routine that is running has finished.
  RoutineScheduler.layer.pipe(Layer.provide(turns)),
  turns,
  agentPorts,
  publisher,
  simulationCharacter,
  mcpCapabilities,
  packets,
  Game.connectionLayer,
  Game.appUpdateLayer,
  Turns.readyLayer,
).pipe(Layer.provideMerge(services));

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
  desktopPort?: number;
  /**
   * Replaces the environment as the source of the `WISP_*` configuration in
   * `startServer`. Effect callers provide a `ConfigProvider` instead.
   */
  configProvider?: ConfigProvider.ConfigProvider;
}

/** The services the in-process agent's tools reach the server through. */
type AgentPortServices = Layer.Success<typeof agentPorts>;

/**
 * Composition root of the Wisp server: on the domain layers above, writes
 * `bridge.pid`, serves the Desktop API, connects the saved WoW folder and
 * waits for the agent to load, and returns `{ session, receive }` in the
 * caller's scope.
 *
 * Its first finalizer, registered last below, opens `Lifecycle.stopping` and
 * interrupts the turns still running; the desktop server stops next, and
 * then the domain layers close in their own order.
 */
export const makeServer = Effect.fn('Server.make')(
  function* (options: ServerOptions, requestStop: () => void) {
    const context = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(context);
    const { stopping } = yield* Lifecycle.Lifecycle;
    const appConfig = yield* AppConfig.AppConfig;
    const runtime = appConfig.paths.runtime;
    const { version: bridgeVersion } = yield* AppVersion.AppVersion;
    const settings = yield* Settings.Settings;
    const features = yield* Features.Features;
    const sessionState = yield* SessionState.SessionState;
    const turns = yield* Turns.TurnRunner;
    const engine = yield* Turns.Engine;
    const transport = yield* Game.GameTransport;
    const packets = yield* Game.GamePackets;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fs.writeFileString(path.join(runtime, 'bridge.pid'), String(process.pid));
    // The stop the desktop asked for, once its response has had time to leave.
    const stopRequest = yield* FiberHandle.make();
    const desktopStop = stopping.open.pipe(
      // Let the desktop response reach the caller before we close its listener.
      Effect.andThen(
        FiberHandle.run(
          stopRequest,
          Effect.sleep('200 millis').pipe(Effect.andThen(Effect.sync(requestStop))),
          { onlyIfMissing: true },
        ),
      ),
      Effect.asVoid,
    );
    // Stops with the scope, before the work it serves.
    yield* Layer.build(
      desktopServerLayer({ runtime, port: options.desktopPort ?? 43190 }).pipe(
        Layer.provide([
          authHandlers,
          Models.connectionHandlers,
          searchHandlers,
          Models.modelHandlers,
          Mcp.mcpHandlers,
          panelHandlers,
          routineHandlers,
          simulatorHandlers,
          Game.appUpdateHandlers,
          Game.addonHandlers,
          featureHandlers,
        ]),
        Layer.provide(desktopMiddlewareLayer),
        Layer.provide(desktopTokenLayer),
        Layer.provide([DesktopStatus.hostLayer(desktopStop), NodeCrypto.layerSecureRandom]),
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
    yield* Effect.logInfo('Wisp started').pipe(
      Effect.annotateLogs({
        event: 'bridge.started',
        version: bridgeVersion,
        channel: features.channel,
      }),
    );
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
    yield* engine.loaded;
    yield* Fiber.join(transportStartup);
    return {
      session: sessionState,
      /** The ports the server gives the in-process agent's tools. */
      agentPorts: yield* Effect.context<AgentPortServices>(),
      receive: (packet: Parameters<typeof packets.receive>[0]) =>
        runPromise(packets.receive(packet)),
    };
  },
  // Startup cannot be interrupted part of the way through.
  Effect.uninterruptible,
  Effect.catchDefect((error) => Effect.fail(error)),
);

function startup<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: (error) => error });
}

export function startServer(options: ServerOptions = {}) {
  const server = startServerEffect(Layer.merge(ServerLayer, serverLogging), options);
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
          Effect.logError('Server shutdown failed').pipe(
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
              Effect.logError('Server cleanup failed').pipe(
                Effect.annotateLogs({ event: 'bridge.cleanup_failed', error: errorMessage(error) }),
              ),
            ),
          )
        : Effect.void,
    ),
  );
  return { ...server, stop };
});

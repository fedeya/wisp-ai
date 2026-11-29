// @effect-migrated
import * as NodeChildProcessSpawner from '@effect/platform-node/NodeChildProcessSpawner';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import { Effect, Fiber, FileSystem, Layer } from 'effect';
import { AgentConfig } from '@wisp/agent/config';
import { applicationDatabaseFile } from '@wisp/db/application-file';
import * as Sql from '@wisp/db/sql-database';
import * as WowBridge from '@wisp/wow-bridge';
import * as ChatGPTAuth from '#/auth';
import * as Capabilities from '#/capabilities';
import * as Chats from '#/chat';
import * as Features from '#/features';
import * as Game from '#/game';
import * as Mcp from '#/integrations/mcp';
import * as WebSearch from '#/integrations/search';
import * as TheWoWDB from '#/integrations/thewowdb';
import * as Models from '#/models';
import * as AppVersion from '#/platform/app-version';
import * as AppConfig from '#/platform/config';
import * as HttpClient from '#/platform/http-client';
import * as Lifecycle from '#/platform/lifecycle';
import * as SecretVault from '#/platform/secret-vault';
import * as SessionState from '#/session';
import * as Settings from '#/settings';
import * as UsageTelemetry from '#/telemetry';
import * as Turns from '#/turns';
import { desktopMiddlewareLayer, desktopServerLayer, desktopTokenLayer } from './http/desktop.ts';
import * as DesktopStatus from './http/status.ts';
import { simulatorHandlers } from './integrations/simulation/api.ts';
import * as SimulationAccess from './integrations/simulation/agent-access.ts';
import * as SimulationCharacter from './integrations/simulation/character.ts';
import * as Simulation from './integrations/simulation/simulator.ts';
import * as AgentMemoryAccess from './memory/agent-access.ts';
import * as MemoryRepository from './memory/repo.ts';
import * as ProductImport from './migrations/product-json.ts';
import * as PanelsAccess from './panels/agent-access.ts';
import { panelHandlers } from './panels/api.ts';
import * as Panels from './panels/repo.ts';
import * as RoutinesAccess from './routines/agent-access.ts';
import { routineHandlers } from './routines/api.ts';
import * as Routines from './routines/repo.ts';
import * as RoutineScheduler from './routines/scheduler.ts';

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
  Layer.provide([SessionState.layer, settingsLayer]),
);

/**
 * The services every domain layer below builds on, on the `SecretVault` and
 * the `Lifecycle` the caller provides.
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
// It disconnects before the packets and the turns it hands work to stop.
const transport = Game.transportLayer.pipe(
  Layer.provide([packets, Game.connectionLayer, WowBridge.layer.pipe(Layer.provide(wowPlatform))]),
);
// Closing stops the ticks once a routine that is running has finished.
const scheduler = RoutineScheduler.layer.pipe(Layer.provide(turns));

/**
 * The Desktop API on `port`, after `bridge.pid` is written. It stops before
 * the work it serves.
 */
const desktop = (port: number) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { paths } = yield* AppConfig.AppConfig;
      return desktopServerLayer({ runtime: paths.runtime, port });
    }),
  ).pipe(
    Layer.provide([
      ChatGPTAuth.authHandlers,
      Models.connectionHandlers,
      WebSearch.searchHandlers,
      Models.modelHandlers,
      Mcp.mcpHandlers,
      panelHandlers,
      routineHandlers,
      simulatorHandlers,
      Game.appUpdateHandlers,
      Game.addonHandlers,
      Features.featureHandlers,
    ]),
    Layer.provide(desktopMiddlewareLayer),
    Layer.provide(desktopTokenLayer),
    Layer.provide([
      DesktopStatus.layer.pipe(
        Layer.provide([Game.connectionLayer, Game.appUpdateLayer, Turns.readyLayer]),
      ),
      Game.controlLayer.pipe(Layer.provide([transport, Game.appUpdateLayer])),
      publisher,
      mcpCapabilities,
      simulationCharacter,
      NodeCrypto.layerSecureRandom,
    ]),
    Layer.provide(Lifecycle.pidFileLayer),
  );

/**
 * The server's start, once everything it serves is up: it connects the saved
 * WoW folder, unless the desktop defers that for an addon install, says Wisp
 * started and waits for the agent to load. Closing it is the shutdown's first
 * step: nothing new starts, and the turns still running are interrupted.
 */
const started = Layer.effectDiscard(
  Effect.gen(function* () {
    const lifecycle = yield* Lifecycle.Lifecycle;
    const { deferWowTransport } = yield* AppConfig.AppConfig;
    const { version } = yield* AppVersion.AppVersion;
    const { channel } = yield* Features.Features;
    const settings = yield* Settings.Settings;
    const session = yield* SessionState.SessionState;
    const runner = yield* Turns.TurnRunner;
    const engine = yield* Turns.Engine;
    const game = yield* Game.GameTransport;
    const connecting = yield* (
      deferWowTransport
        ? Effect.void
        : game.serialize(game.connect((yield* settings.get).wow)).pipe(
            Effect.catchDefect((error) => Effect.fail(error)),
            Effect.catch((error) => Effect.sync(() => game.logError(error))),
          )
    ).pipe(Effect.forkChild());
    yield* Effect.logInfo('Wisp started').pipe(
      Effect.annotateLogs({ event: 'bridge.started', version, channel }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* lifecycle.beginStop;
        yield* Effect.forEach((yield* session.get).chats, runner.interrupt, { discard: true });
      }),
    );
    yield* engine.loaded;
    yield* Fiber.join(connecting);
  }),
);

export interface ServerOptions {
  /** The port the Desktop API listens on; another free one when it is taken. */
  readonly desktopPort: number;
}

/**
 * The whole server, with the Desktop API on `options.desktopPort`, on the
 * `SecretVault` and the `Lifecycle` its caller provides. Besides running, it
 * offers the session, the addon's packets and the agent's ports, which the
 * tests reach the running server through.
 */
export const layerWith = (options: ServerOptions) =>
  Layer.mergeAll(
    started.pipe(Layer.provide([desktop(options.desktopPort), transport, scheduler, turns])),
    packets,
    agentPorts,
  ).pipe(Layer.provideMerge(SessionState.layer), Layer.provide(services));

/**
 * The server `main.ts` launches: the desktop's port and the native secret
 * vault, on the `Lifecycle` that `main.ts` stops it with.
 */
export const ServerLayer = Layer.empty.pipe(
  Layer.provide(layerWith({ desktopPort: 43190 })),
  Layer.provide(
    SecretVault.layer.pipe(
      Layer.provide(AppConfig.layer),
      Layer.provide(NodeChildProcessSpawner.layer.pipe(Layer.provide(wowPlatform))),
    ),
  ),
);

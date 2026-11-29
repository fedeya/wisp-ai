// @effect-migrated
import { Context, Effect, Layer, Option, Schedule } from 'effect';
import type { GameEvent } from '@wisp/wow-bridge';
import { CapabilitySettings, IntegrationState } from '#/capabilities';
import { createCharacterAdoption } from '#/chat';
import { McpCapabilities } from '#/integrations/mcp';
import { ModelCatalog, ModelConnections } from '#/models';
import { AppConfig } from '#/platform/config';
import { SessionState } from '#/session';
import { UsageTelemetry } from '#/telemetry';
import { Engine, TurnRunner } from '#/turns';
import { MemoryRepository } from '../memory/repo.ts';
import { memoryView } from '../memory/view.ts';
import { PanelRepository } from '../panels/repo.ts';
import { RoutineRepository } from '../routines/repo.ts';
import { GameConnection } from './connection.ts';
import { createPacketReceiver } from './packet-receiver.ts';
import { PUBLISH_MIN_INTERVAL_MS } from './publish-scheduler.ts';
import { SnapshotPublisher } from './snapshot-publisher.ts';

/** The addon's packets, which the game transport hands over as they arrive. */
export class GamePackets extends Context.Service<
  GamePackets,
  {
    /** Handles one packet of the running transport, and records the game connection's progress. */
    readonly receive: (packet: GameEvent) => Effect.Effect<void>;
  }
>()('@wisp/server/game/GamePackets') {}

/**
 * The packet receiver on the server's services. Its telemetry also polls what
 * has no event, on the windows a `setInterval` would fire in: whether the
 * addon acknowledged a snapshot.
 */
export const layer = Layer.effect(
  GamePackets,
  Effect.gen(function* () {
    const session = yield* SessionState;
    const telemetry = yield* UsageTelemetry;
    const connection = yield* GameConnection;
    const panels = yield* PanelRepository;
    const memory = yield* MemoryRepository;
    const receivePacket = yield* createPacketReceiver({
      telemetry,
      engine: (yield* Engine).sessions,
      request: connection.request,
      integrationState: yield* IntegrationState,
      capabilitySettings: yield* CapabilitySettings,
      models: yield* ModelConnections,
      routineRepository: yield* RoutineRepository,
      panelRepository: panels,
      memoryRepository: memory,
      catalog: yield* ModelCatalog,
      setCapability: (yield* McpCapabilities).setCapability,
      memorySnapshot: (identity) =>
        memoryView(identity).pipe(Effect.provideService(MemoryRepository, memory)),
      turns: yield* TurnRunner,
      adoptCharacter: yield* createCharacterAdoption({ panels }),
      runtime: (yield* AppConfig).paths.runtime,
      snapshot: yield* SnapshotPublisher,
    });
    const observeGameConnection = Effect.gen(function* () {
      const connected = yield* connection.gameConnected;
      const current = yield* connection.current;
      yield* telemetry.gameConnectionProgress({
        connected,
        hasReadySnapshot: Option.match(current, {
          onNone: () => false,
          onSome: (transport) => transport.status().readyPublished,
        }),
      });
    });
    yield* observeGameConnection.pipe(
      Effect.schedule(Schedule.windowed(PUBLISH_MIN_INTERVAL_MS)),
      Effect.forkScoped,
    );
    return GamePackets.of({
      receive: Effect.fnUntraced(function* (packet: GameEvent) {
        const previousSession = (yield* session.get).activeTransport;
        yield* observeGameConnection;
        yield* receivePacket(packet);
        if ((yield* session.get).activeTransport !== previousSession) {
          yield* telemetry.gameConnectionStarted;
        }
      }),
    });
  }),
);

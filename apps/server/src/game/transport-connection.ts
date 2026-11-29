import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Scope,
  Semaphore,
  Stream,
} from 'effect';
import { WowBridge } from '@wisp/wow-bridge';
import type { GameEvent } from '@wisp/wow-bridge';
import { CapabilitySettings, IntegrationState } from '#/capabilities';
import { errorMessage } from '#/platform/errors';
import { Lifecycle } from '#/platform/lifecycle';
import { SessionState } from '#/session';
import { Settings } from '#/settings';
import { GameConnection } from './connection.ts';
import { GamePackets } from './packets.ts';

export interface TransportConnectionDependencies {
  wowBridge: WowBridge['Service'];
  integrationState: Pick<IntegrationState['Service'], 'reset'>;
  capabilitySettings: Pick<CapabilitySettings['Service'], 'publish'>;
  /** Packets from the current transport only; a replaced one is ignored. */
  receive: (event: GameEvent) => Effect.Effect<void>;
  /** Persist a WoW folder the user picked once its transport has started. */
  saveWow: (wow: string) => Effect.Effect<void, unknown>;
  isStopping: () => boolean;
}

export interface TransportConnection {
  /**
   * Run `work` after every earlier transport operation has settled, so
   * connects and disconnects never interleave. A failed earlier operation does
   * not block later ones.
   */
  serialize<E>(work: Effect.Effect<void, E>): Effect.Effect<void, E>;
  /** Replace the transport with one for `wow`; call inside `serialize`. */
  connect(wow: string | undefined, save?: boolean): Effect.Effect<void, unknown>;
  /** Stop the transport and forget the game session; call inside `serialize`. */
  disconnect: Effect.Effect<void>;
  logError(error: unknown): void;
}

/** Owns the addon's disk transport: connecting, replacing and disconnecting it. */
export const createTransportConnection = Effect.fnUntraced(function* (
  deps: TransportConnectionDependencies,
): Effect.fn.Return<
  TransportConnection,
  never,
  FileSystem.FileSystem | Path.Path | SessionState | GameConnection
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const session = yield* SessionState;
  const running = yield* GameConnection;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const { wowBridge, integrationState, capabilitySettings } = deps;
  let wowDirectory: string | undefined;
  let connectionScope: Scope.Closeable | undefined;
  const transportLock = yield* Semaphore.make(1);

  function logError(error: unknown) {
    runFork(
      Effect.logError('Game transport failed').pipe(
        Effect.annotateLogs({ event: 'transport.failed', error: errorMessage(error) }),
      ),
    );
  }

  const disconnect = Effect.gen(function* () {
    const previous = connectionScope;
    connectionScope = undefined;
    yield* running.set(Option.none());
    wowDirectory = undefined;
    yield* session.stage((state) => ({
      ...state,
      activeTransport: '',
      currentCharacterKey: undefined,
      routinePresence: undefined,
      memoryViewRequest: undefined,
    }));
    yield* integrationState.reset;
    yield* session.commit;
    if (previous) yield* Scope.close(previous, Exit.void);
    yield* capabilitySettings.publish.pipe(
      Effect.catch((error) => Effect.sync(() => logError(error))),
    );
  });

  const connect = Effect.fnUntraced(function* (wow: string | undefined, save = false) {
    if (deps.isStopping() || wowDirectory === wow) return;
    yield* disconnect;
    if (
      !wow ||
      !(yield* fs
        .exists(path.join(wow, 'Interface', 'AddOns', 'WispAI', 'WispAI.toc'))
        .pipe(Effect.orElseSucceed(() => false)))
    ) {
      if (save) {
        return yield* Effect.fail(Error('The Wisp addon is missing from the selected WoW folder.'));
      }
      return;
    }
    const scope = yield* Scope.make();
    connectionScope = scope;
    yield* Effect.gen(function* () {
      const connection = yield* wowBridge.open(wow).pipe(Scope.provide(scope));
      yield* running.set(Option.some(connection));
      wowDirectory = wow;
      yield* connection.events.pipe(
        Stream.runForEach((event) =>
          Effect.suspend(() =>
            connectionScope === scope ? deps.receive(event) : Effect.void,
          ).pipe(Effect.catchDefect((error) => Effect.sync(() => logError(error)))),
        ),
        Effect.forkIn(scope, { uninterruptible: false }),
      );
      if (save) yield* deps.saveWow(wow);
    }).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? disconnect : Effect.void)));
  });

  return {
    serialize: (work) => transportLock.withPermit(Effect.uninterruptible(work)),
    connect,
    disconnect,
    logError,
  };
});

/** The addon's disk transport, as `createTransportConnection` owns it. */
export class GameTransport extends Context.Service<GameTransport, TransportConnection>()(
  '@wisp/server/game/GameTransport',
) {}

/**
 * The transport, handing each packet to `GamePackets` and saving a WoW folder
 * the player picked to `Settings`. Closing disconnects it, once the work that
 * could still reach the game has stopped.
 */
export const layer = Layer.effect(
  GameTransport,
  Effect.gen(function* () {
    const settings = yield* Settings;
    const packets = yield* GamePackets;
    const { stopping } = yield* Lifecycle;
    const transport = yield* createTransportConnection({
      wowBridge: yield* WowBridge,
      integrationState: yield* IntegrationState,
      capabilitySettings: yield* CapabilitySettings,
      receive: packets.receive,
      saveWow: (wow) =>
        settings.update({ wow }).pipe(
          Effect.asVoid,
          // What Node's file system failed with, as the desktop showed it.
          Effect.catchTag('PlatformError', (error) => Effect.fail(error.cause ?? error)),
        ),
      isStopping: () => stopping.isOpen(),
    });
    yield* Effect.addFinalizer(() => transport.serialize(transport.disconnect));
    return GameTransport.of(transport);
  }),
);

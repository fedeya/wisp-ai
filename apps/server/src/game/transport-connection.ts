// @effect-migrated
import {
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Path,
  Ref,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from 'effect';
import type { PlatformError } from 'effect/PlatformError';
import { WowBridge } from '@wisp/wow-bridge';
import { CapabilitySettings, IntegrationState } from '#/capabilities';
import { errorMessage } from '#/platform/errors';
import { Lifecycle } from '#/platform/lifecycle';
import { SessionState } from '#/session';
import { Settings } from '#/settings';
import { GameConnection } from './connection.ts';
import { GamePackets } from './packets.ts';

/** The WoW folder the player picked has no Wisp addon. */
export class AddonMissing extends Schema.TaggedError<AddonMissing>()('AddonMissing', {}) {
  override get message() {
    return 'The Wisp addon is missing from the selected WoW folder.';
  }
}

/**
 * The WoW folder the player picked could not be saved. `cause` is what Node's
 * file system failed with, which the desktop shows as it is.
 */
export class WowFolderSaveFailed extends Schema.TaggedError<WowFolderSaveFailed>()(
  'WowFolderSaveFailed',
  { cause: Schema.Defect() },
) {}

/** Why the transport could not connect a WoW folder. */
export type ConnectError = AddonMissing | WowFolderSaveFailed | PlatformError;

/** The addon's disk transport: connecting, replacing and disconnecting it. */
export class GameTransport extends Context.Service<
  GameTransport,
  {
    /**
     * Run `work` after every earlier transport operation has settled, so
     * connects and disconnects never interleave. A failed earlier operation does
     * not block later ones.
     */
    readonly serialize: <E>(work: Effect.Effect<void, E>) => Effect.Effect<void, E>;
    /**
     * Replace the transport with one for `wow`, and save `wow` once it has
     * started when `save` says the player picked it; call inside `serialize`.
     */
    readonly connect: (
      wow: string | undefined,
      save?: boolean,
    ) => Effect.Effect<void, ConnectError>;
    /** Stop the transport and forget the game session; call inside `serialize`. */
    readonly disconnect: Effect.Effect<void>;
    /** Logs a failure of the transport. */
    readonly logError: (error: unknown) => Effect.Effect<void>;
  }
>()('@wisp/server/game/GameTransport') {}

/**
 * The transport, handing each packet of the current connection to
 * `GamePackets` and saving a WoW folder the player picked to `Settings`.
 * Closing disconnects it, once the work that could still reach the game has
 * stopped.
 */
export const layer = Layer.effect(
  GameTransport,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const session = yield* SessionState;
    const running = yield* GameConnection;
    const wowBridge = yield* WowBridge;
    const integrationState = yield* IntegrationState;
    const capabilitySettings = yield* CapabilitySettings;
    const settings = yield* Settings;
    const packets = yield* GamePackets;
    const { stopping } = yield* Lifecycle;
    /** The connection's scope, from the moment it opens; a replaced one is ignored. */
    const current = yield* Ref.make(Option.none<Scope.Closeable>());
    /** The folder of the connection that started, which a repeated connect leaves alone. */
    const wowDirectory = yield* Ref.make(Option.none<string>());
    const transportLock = yield* Semaphore.make(1);

    const logError = (error: unknown) =>
      Effect.logError('Game transport failed').pipe(
        Effect.annotateLogs({ event: 'transport.failed', error: errorMessage(error) }),
      );

    const disconnect = Effect.gen(function* () {
      const previous = yield* Ref.getAndSet(current, Option.none());
      yield* running.set(Option.none());
      yield* Ref.set(wowDirectory, Option.none());
      yield* session.stage((state) => ({
        ...state,
        activeTransport: '',
        currentCharacterKey: undefined,
        routinePresence: undefined,
        memoryViewRequest: undefined,
      }));
      yield* integrationState.reset;
      yield* session.commit;
      if (Option.isSome(previous)) yield* Scope.close(previous.value, Exit.void);
      yield* capabilitySettings.publish.pipe(Effect.catch(logError));
    });

    const saveWow = (wow: string) =>
      settings.update({ wow }).pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) =>
            new WowFolderSaveFailed({
              // What Node's file system failed with, as the desktop showed it.
              cause: error._tag === 'PlatformError' ? (error.cause ?? error) : error,
            }),
        ),
      );

    const connect = Effect.fnUntraced(function* (wow: string | undefined, save = false) {
      const connected = yield* Ref.get(wowDirectory);
      if (stopping.isOpen() || Option.getOrUndefined(connected) === wow) return;
      yield* disconnect;
      if (
        !wow ||
        !(yield* fs
          .exists(path.join(wow, 'Interface', 'AddOns', 'WispAI', 'WispAI.toc'))
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        if (save) return yield* new AddonMissing();
        return;
      }
      const scope = yield* Scope.make();
      yield* Ref.set(current, Option.some(scope));
      yield* Effect.gen(function* () {
        const connection = yield* wowBridge.open(wow).pipe(Scope.provide(scope));
        yield* running.set(Option.some(connection));
        yield* Ref.set(wowDirectory, Option.some(wow));
        yield* connection.events.pipe(
          Stream.runForEach((event) =>
            Ref.get(current).pipe(
              Effect.flatMap((now) =>
                Option.isSome(now) && now.value === scope ? packets.receive(event) : Effect.void,
              ),
              Effect.catchDefect(logError),
            ),
          ),
          Effect.forkIn(scope, { uninterruptible: false }),
        );
        if (save) yield* saveWow(wow);
      }).pipe(Effect.onError(() => disconnect));
    });

    const transport = GameTransport.of({
      serialize: (work) => transportLock.withPermit(Effect.uninterruptible(work)),
      connect,
      disconnect,
      logError,
    });
    yield* Effect.addFinalizer(() => transport.serialize(transport.disconnect));
    return transport;
  }),
);

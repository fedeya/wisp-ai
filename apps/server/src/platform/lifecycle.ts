// @effect-migrated
import {
  Context,
  Deferred,
  Duration,
  Effect,
  FiberHandle,
  FileSystem,
  Latch,
  Layer,
  Path,
} from 'effect';
import { AppConfig } from '#/platform/config';

/** The server's run: whether it has started stopping, and the stop the desktop asks for. */
export class Lifecycle extends Context.Service<
  Lifecycle,
  {
    /**
     * Opens once, when the server starts stopping or the desktop asks it to
     * stop. Work that would start something new checks it, so nothing begins
     * while the server's resources close.
     */
    readonly stopping: Latch.Latch;
    /**
     * Opens `stopping`, and stops the server once the response that asked for
     * it has had time to leave, 200 ms later. A second request changes nothing.
     */
    readonly requestStop: Effect.Effect<void>;
    /** Starts the shutdown: opens `stopping` and drops a stop request still waiting. */
    readonly beginStop: Effect.Effect<void>;
    /** Completes once a requested stop is due; `main.ts` then stops the server. */
    readonly stopRequested: Effect.Effect<void>;
  }
>()('@wisp/server/Lifecycle') {}

/** A server that has not started stopping; a stop request waits in the layer's scope. */
export const layer = Layer.effect(
  Lifecycle,
  Effect.gen(function* () {
    const stopping = yield* Latch.make();
    const due = yield* Deferred.make<void>();
    const pending = yield* FiberHandle.make();
    return Lifecycle.of({
      stopping,
      requestStop: stopping.open.pipe(
        Effect.andThen(
          FiberHandle.run(
            pending,
            Effect.sleep('200 millis').pipe(Effect.andThen(Deferred.succeed(due, undefined))),
            { onlyIfMissing: true },
          ),
        ),
        Effect.asVoid,
      ),
      beginStop: stopping.open.pipe(Effect.andThen(FiberHandle.clear(pending))),
      stopRequested: Deferred.await(due),
    });
  }),
);

/** How long a crashing server may spend releasing SQLite and the agent before it exits. */
export const CRASH_SHUTDOWN = Duration.seconds(5);

/**
 * Runs `exit` once a crashing server has spent `CRASH_SHUTDOWN` releasing its
 * resources. `main.ts` runs it in the scope that closes after they are
 * released, so a shutdown that finishes in time interrupts it first.
 */
export const crashDeadline = <E, R>(exit: Effect.Effect<void, E, R>) =>
  Effect.sleep(CRASH_SHUTDOWN).pipe(Effect.andThen(exit));

/** Writes the server's process id to `bridge.pid` in the runtime folder. */
export const pidFileLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { paths } = yield* AppConfig;
    const path = yield* Path.Path;
    yield* (yield* FileSystem.FileSystem).writeFileString(
      path.join(paths.runtime, 'bridge.pid'),
      String(process.pid),
    );
  }),
);

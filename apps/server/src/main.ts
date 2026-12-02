import { runMain } from '@effect/platform-node/NodeRuntime';
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  Layer,
  Option,
  Ref,
  Runtime,
} from 'effect';
import { errorMessage } from '#/platform/errors';
import * as Lifecycle from '#/platform/lifecycle';
import { serverLogging } from '#/platform/logger';
import { ServerLayer } from './server.ts';

let crashing = false;

const startupFailed = (error: unknown) =>
  Effect.logError('Server startup failed').pipe(
    Effect.annotateLogs({ event: 'bridge.startup_failed', error: errorMessage(error) }),
  );

/**
 * Reports what failed while the server's layers closed: each defect besides
 * the one its startup failed with.
 */
const shutdownFailed = Effect.fnUntraced(function* (
  exit: Exit.Exit<never, unknown>,
  startupFailure: Option.Option<unknown>,
) {
  const defects = Exit.isFailure(exit)
    ? exit.cause.reasons
        .filter(Cause.isDieReason)
        .map((reason) => reason.defect)
        .filter((defect) => Option.isNone(startupFailure) || defect !== startupFailure.value)
    : [];
  if (defects.length === 0) {
    return;
  }
  const error = new AggregateError(defects, 'Runtime cleanup failed');
  yield* Effect.logError('Server shutdown failed').pipe(
    Effect.annotateLogs({ event: 'bridge.shutdown_failed', error: errorMessage(error) }),
  );
  return yield* Effect.fail(error);
});

const program = Effect.gen(function* () {
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const runSync = Effect.runSyncWith(context);
  const crashed = yield* Deferred.make<void, Error>();
  // Made before the listeners' finalizer, so it closes after them: a crash
  // that reaches `onCrash` always starts the deadline.
  const startDeadline = yield* FiberHandle.makeRuntime<never>();

  // A rejection is local to the promise that failed: record it and keep serving.
  const onRejection = (reason: unknown) => {
    runFork(
      Effect.logError('Unhandled promise rejection').pipe(
        Effect.annotateLogs({ event: 'bridge.unhandled_rejection', error: errorMessage(reason) }),
      ),
    );
  };

  // An uncaught exception may leave state half updated. Log before cleanup and exit.
  const onCrash = (error: Error) => {
    runSync(
      Effect.logFatal('Uncaught exception; stopping the server').pipe(
        Effect.annotateLogs({ event: 'bridge.uncaught_exception', error: errorMessage(error) }),
      ),
    );
    if (crashing) return;
    crashing = true;
    // Closing the program's scope, once the server is released, interrupts it.
    startDeadline(Lifecycle.crashDeadline(Effect.sync(() => process.exit(1))));
    Deferred.doneUnsafe(crashed, Effect.fail(error));
  };

  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onCrash);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onCrash);
    }),
  );

  const { stopRequested } = yield* Lifecycle.Lifecycle;
  // What startup failed with, so its own defect is not reported again as a shutdown failure.
  const startupFailure = yield* Ref.make(Option.none<unknown>());
  const server = ServerLayer.pipe(
    Layer.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.suspend(() => {
            const error = Cause.squash(cause);
            return Ref.set(startupFailure, Option.some(error)).pipe(
              Effect.andThen(startupFailed(error)),
            );
          }),
    ),
  );

  // The server runs until the desktop asks it to stop, it crashes or the process is interrupted.
  yield* Effect.acquireUseRelease(
    Effect.forkChild(Layer.launch(server)),
    (running) =>
      Effect.raceFirst(
        Fiber.join(running),
        Effect.raceFirst(stopRequested, Deferred.await(crashed)),
      ),
    (running) =>
      Fiber.interrupt(running).pipe(
        Effect.andThen(Fiber.await(running)),
        Effect.flatMap((exit) =>
          Effect.flatMap(Ref.get(startupFailure), (failure) => shutdownFailed(exit, failure)),
        ),
      ),
  );
}).pipe(Effect.scoped, Effect.provide(Layer.merge(Lifecycle.layer, serverLogging)));

runMain(program, {
  disableErrorReporting: true,
  teardown(exit, onExit) {
    if (crashing) {
      onExit(1);
    } else if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) {
      // Keep SIGINT and SIGTERM as successful, graceful stops.
      onExit(0);
    } else {
      Runtime.defaultTeardown(exit, onExit);
    }
  },
});

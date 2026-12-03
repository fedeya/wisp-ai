import { describe, expect, it } from '@effect/vitest';
import { Deferred, Duration, Effect, Exit, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { CRASH_SHUTDOWN, crashDeadline } from '#/platform/lifecycle';

describe('crashDeadline', () => {
  it.effect('exits once a crashing server has spent five seconds shutting down', () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<void>();
      yield* crashDeadline(Deferred.succeed(exited, undefined)).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.subtract(CRASH_SHUTDOWN, Duration.millis(1)));
      expect(yield* Deferred.isDone(exited)).toBe(false);
      yield* TestClock.adjust(Duration.millis(1));
      expect(yield* Deferred.isDone(exited)).toBe(true);
    }),
  );

  it.effect('never exits once its scope closed in time', () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<void>();
      const scope = yield* Scope.make();
      yield* crashDeadline(Deferred.succeed(exited, undefined)).pipe(Effect.forkIn(scope));
      yield* TestClock.adjust(Duration.seconds(4));
      yield* Scope.close(scope, Exit.void);
      yield* TestClock.adjust(Duration.seconds(10));
      expect(yield* Deferred.isDone(exited)).toBe(false);
    }),
  );
});

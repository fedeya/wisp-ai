import { expect, it } from '@effect/vitest';
import { Effect, Exit, Fiber, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { Service as Game, unavailableGameAccess } from '../src/contract/game.ts';
import { HostError } from '../src/contract/errors.ts';
import { runGame } from '../src/tools/game-tool.ts';

const game = (access: Partial<Game['Service']>) =>
  Layer.succeed(Game, Game.of({ ...unavailableGameAccess, ...access }));

it.effect('a game failure is the message the model reads', () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(runGame((access) => access.readTarget('session', {})));
    expect(failure).toMatchObject({
      _tag: 'ToolError',
      message: 'No active connection for this character',
    });
  }).pipe(Effect.provide(game({}))),
);

it.effect('a failure the host reports reads as the message of the error it carries', () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(runGame((access) => access.readTarget('session', {})));
    expect(failure).toMatchObject({ _tag: 'ToolError', message: 'The addon did not answer' });
  }).pipe(
    Effect.provide(
      game({
        readTarget: () =>
          Effect.fail(new HostError({ cause: new Error('The addon did not answer') })),
      }),
    ),
  ),
);

it.effect(
  'a game call past its budget fails with a message that says the game did not answer',
  () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.flip(runGame((access) => access.readTarget('session', {}))),
      );
      yield* TestClock.adjust('34 seconds');
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust('1 second');
      expect(yield* Fiber.join(fiber)).toMatchObject({
        _tag: 'ToolError',
        message: 'The game did not answer within 35 seconds.',
      });
    }).pipe(Effect.provide(game({ readTarget: () => Effect.never }))),
);

it.effect('a longer budget names its own seconds', () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      Effect.flip(runGame((access) => access.readTarget('session', {}), 60_000)),
    );
    yield* TestClock.adjust('59 seconds');
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust('1 second');
    expect(yield* Fiber.join(fiber)).toMatchObject({
      message: 'The game did not answer within 60 seconds.',
    });
  }).pipe(Effect.provide(game({ readTarget: () => Effect.never }))),
);

it.effect('a game call interrupted before its budget stays interrupted, not failed', () =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runGame((access) => access.readTarget('session', {})));
    yield* TestClock.adjust('10 seconds');
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(Exit.hasFails(exit)).toBe(false);
  }).pipe(Effect.provide(game({ readTarget: () => Effect.never }))),
);

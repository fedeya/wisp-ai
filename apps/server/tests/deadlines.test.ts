import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
import * as ChatGPT from '../src/auth/errors.ts';
import * as Responses from '../src/integrations/search/responses.ts';
import * as ProviderHttp from '../src/models/provider-http.ts';

/** What `effect`, which never ends, fails with once `seconds` pass. */
const failureAfter = <E>(seconds: number, effect: Effect.Effect<never, E>) =>
  Effect.gen(function* () {
    const fiber = yield* effect.pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust(seconds * 1000 - 1);
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust(1);
    return yield* Fiber.join(fiber);
  });

describe('request deadlines say which request ran out of time', () => {
  it.effect('a ChatGPT account request', () =>
    Effect.gen(function* () {
      const error = yield* failureAfter(15, Effect.never.pipe(ChatGPT.withDeadline('15 seconds')));
      // A `TimeoutError`, so the failure is still reported as a timeout.
      expect(Cause.isTimeoutError(error.cause)).toBe(true);
      expect(Cause.isTimeoutError(error.cause) && error.cause.message).toBe(
        'ChatGPT did not answer within 15 seconds.',
      );
    }),
  );

  it.effect('a request to an AI provider', () =>
    Effect.gen(function* () {
      const error = yield* failureAfter(
        20,
        Effect.never.pipe(ProviderHttp.withDeadline('20 seconds')),
      );
      expect(Cause.isTimeoutError(error.cause)).toBe(true);
      expect(Cause.isTimeoutError(error.cause) && error.cause.message).toBe(
        'The AI provider did not answer within 20 seconds.',
      );
    }),
  );

  it.effect('a web search through ChatGPT', () =>
    Effect.gen(function* () {
      const error = yield* failureAfter(
        35,
        Effect.never.pipe(Responses.withDeadline('35 seconds')),
      );
      expect(error.message).toBe('ChatGPT did not finish the web search within 35 seconds.');
    }),
  );
});

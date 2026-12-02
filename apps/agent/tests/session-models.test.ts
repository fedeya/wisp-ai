import { expect, it } from '@effect/vitest';
import { Cause, Effect, Fiber, FileSystem, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import * as Capabilities from '../src/config/capabilities.ts';
import { ModelHost } from '../src/contract/agent-rpc.ts';
import { errorText } from '../src/contract/errors.ts';
import { SessionModels } from '../src/models/session-models.ts';

/** Session models on a host that never says which model a session uses. */
const silentHost = SessionModels.layer.pipe(
  Layer.provide([
    Layer.succeed(
      ModelHost,
      ModelHost.of({ selected: () => Effect.never, send: () => Effect.never }),
    ),
    Capabilities.layerFromFile(() => undefined).pipe(Layer.provide(FileSystem.layerNoop({}))),
  ]),
);

it.effect('a host that does not choose the model within 15 seconds fails as a timeout', () =>
  Effect.gen(function* () {
    const models = yield* SessionModels;
    const fiber = yield* models.selected('session').pipe(Effect.flip, Effect.forkChild);
    yield* TestClock.adjust('14999 millis');
    expect(fiber.pollUnsafe()).toBeUndefined();
    yield* TestClock.adjust('1 millis');
    const error = yield* Fiber.join(fiber);
    // A `TimeoutError`, so the turn is reported as timed out.
    expect(Cause.isTimeoutError(error.cause)).toBe(true);
    expect(errorText(error)).toBe("Wisp did not choose the chat's model within 15 seconds.");
  }).pipe(Effect.provide(silentHost)),
);

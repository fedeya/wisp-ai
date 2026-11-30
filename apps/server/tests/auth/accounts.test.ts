import { expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Exit, Fiber, Layer, Ref, Scope, Stream } from 'effect';
import { AccountOperations, accountsLayer } from '#/auth';
import { errorMessage } from '#/platform/errors';
import { Lifecycle, layer as lifecycleLayer } from '#/platform/lifecycle';
import { initialSession, layerFrom } from '#/session';
import { newChat } from '#/chat';
import { Settings } from '#/settings';
import type { SettingsValues } from '#/settings';

const savedSettings = Layer.effect(
  Settings,
  Effect.map(Ref.make<SettingsValues>({}), (saved) =>
    Settings.of({
      get: Ref.get(saved),
      update: (patch) => Ref.updateAndGet(saved, (values) => ({ ...values, ...patch })),
    }),
  ),
);

/**
 * Account operations, their lifecycle and settings, on a session whose chat
 * is working when `activeTurn` is set, built in a scope the test closes.
 */
const open = Effect.fnUntraced(function* (options: { activeTurn?: boolean } = {}) {
  const chat = {
    ...newChat('chat', 'live'),
    status: options.activeTurn ? ('working' as const) : ('done' as const),
  };
  const scope = yield* Scope.make();
  const context = yield* Layer.buildWithScope(
    accountsLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(lifecycleLayer, layerFrom(initialSession([chat])), savedSettings),
      ),
    ),
    scope,
  );
  const operations = Context.get(context, AccountOperations);
  // Counts the operations it announces.
  const announced = yield* Ref.make(0);
  yield* operations.completed.pipe(
    Stream.runForEach(() => Ref.update(announced, (count) => count + 1)),
    Effect.forkIn(scope, { startImmediately: true }),
  );
  return {
    scope,
    operations,
    announced,
    stopping: Context.get(context, Lifecycle).stopping,
    settings: Context.get(context, Settings),
  };
});

const refusal = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), errorMessage);

it.effect('runs one account operation at a time and announces it once it settles', () =>
  Effect.gen(function* () {
    const { scope, operations } = yield* open();
    const announced = yield* operations.completed.pipe(
      Stream.take(1),
      Stream.runDrain,
      Effect.forkChild({ startImmediately: true }),
    );
    const finish = yield* Deferred.make<string>();
    const first = yield* operations.run(Deferred.await(finish)).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    expect(yield* operations.busy).toBe(true);
    expect(yield* refusal(operations.run(Effect.succeed('second')))).toBe(
      'Wait for the active operation to finish.',
    );
    // Closing waits for the running operation.
    const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
    yield* Effect.yieldNow;
    expect(closing.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(finish, 'done');
    expect(yield* Fiber.join(first)).toBe('done');
    yield* Fiber.join(closing);
    expect(yield* operations.busy).toBe(false);
    yield* Fiber.join(announced);
  }),
);

it.effect('keeps running an operation whose request went away', () =>
  Effect.gen(function* () {
    const { scope, operations } = yield* open();
    const finish = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const request = yield* operations
      .run(Deferred.await(finish).pipe(Effect.andThen(Deferred.succeed(finished, undefined))))
      .pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(request);
    expect(yield* operations.busy).toBe(true);
    yield* Deferred.succeed(finish, undefined);
    yield* Deferred.await(finished);
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect('refuses while a turn runs or the server stops', () =>
  Effect.gen(function* () {
    const working = yield* open({ activeTurn: true });
    expect(yield* refusal(working.operations.run(Effect.succeed(1)))).toMatch(/Wait/);
    yield* Scope.close(working.scope, Exit.void);

    const { scope, operations, stopping } = yield* open();
    yield* stopping.open;
    expect(yield* refusal(operations.run(Effect.succeed(1)))).toMatch(/Wait/);
    expect(yield* refusal(operations.saveModel('model'))).toBe('Wisp is stopping.');
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect('announces nothing when the server stopped during the operation', () =>
  Effect.gen(function* () {
    const { scope, operations, stopping, announced } = yield* open();
    expect(
      yield* refusal(operations.run(stopping.open.pipe(Effect.andThen(Effect.fail('failed'))))),
    ).toBe('failed');
    expect(yield* operations.busy).toBe(false);
    yield* Effect.yieldNow;
    expect(yield* Ref.get(announced)).toBe(0);
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect('saves the default model', () =>
  Effect.gen(function* () {
    const { scope, operations, settings } = yield* open();
    yield* operations.saveModel('model');
    expect((yield* settings.get).model).toBe('model');
    yield* Scope.close(scope, Exit.void);
  }),
);

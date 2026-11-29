import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Layer, Scope, Stream } from 'effect';
import { AgentEngine, HistoryError, make } from '../src/engine.ts';
import type { EngineRun } from '../src/engine.ts';

/** An engine whose turns emit one event, and whose layer reports when it closes. */
const engineLayer = (closed: Deferred.Deferred<void>) =>
  Layer.effect(
    AgentEngine,
    Effect.acquireRelease(
      Effect.succeed(
        AgentEngine.of({
          preload: Effect.void,
          send: () => Stream.make({ type: 'turn.started', data: {} }),
          compact: () => Stream.empty,
          end: () =>
            Effect.fail(new HistoryError({ operation: 'delete', cause: new Error('Gone') })),
        }),
      ),
      () => Deferred.succeed(closed, undefined),
    ),
  );

/** A signal that never aborts. */
const idle = new AbortController().signal;

/** Every event of a turn, then its result. */
const drain = (run: EngineRun) =>
  Effect.promise(async () => {
    const events = [];
    for await (const event of run.events) events.push(event);
    return { events, result: await run.result };
  });

it.effect('a turn streams its events and settles; closing the scope closes the layer', () =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>();
    const scope = yield* Scope.make();
    const engine = yield* make(engineLayer(closed)).pipe(Scope.provide(scope));
    yield* engine.preload;
    const turn = yield* drain(engine.send('s', { text: 'Hi' }, idle, 'c'));
    expect(turn).toEqual({
      events: [{ type: 'turn.started', data: {} }],
      result: { status: 'completed' },
    });
    yield* Effect.flip(Effect.tryPromise({ try: () => engine.end('s'), catch: (error) => error }));
    yield* Scope.close(scope, Exit.void);
    yield* Deferred.await(closed);
  }),
);

it.effect('an engine that fails to build fails each turn, not the host', () =>
  Effect.gen(function* () {
    const engine = yield* make(Layer.effect(AgentEngine, Effect.die(new Error('Broken engine'))));
    const turn = yield* drain(engine.send('s', { text: 'Hi' }, idle, 'c'));
    expect(turn.events).toEqual([]);
    expect(turn.result).toMatchObject({ status: 'failed', error: { message: 'Broken engine' } });
  }),
);

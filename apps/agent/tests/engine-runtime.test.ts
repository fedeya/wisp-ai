import { expect, it } from '@effect/vitest';
import { Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from 'effect';
import {
  AgentEngine,
  HistoryError,
  HostError,
  make,
  ModelError,
  TurnFailed,
} from '../src/engine.ts';

/** An engine whose turns stream `turn`, and whose layer reports when it closes. */
const engineLayer = (
  closed: Deferred.Deferred<void>,
  turn: AgentEngine['Service']['send'] = () => Stream.make({ type: 'turn.started', data: {} }),
) =>
  Layer.effect(
    AgentEngine,
    Effect.acquireRelease(
      Effect.succeed(
        AgentEngine.of({
          preload: Effect.void,
          send: turn,
          compact: () => Stream.empty,
          end: () =>
            Effect.fail(new HistoryError({ operation: 'delete', cause: new Error('Gone') })),
        }),
      ),
      () => Deferred.succeed(closed, undefined),
    ),
  );

it.effect('a turn streams its events and ends; closing the scope closes the layer', () =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>();
    const scope = yield* Scope.make();
    const engine = yield* make(engineLayer(closed)).pipe(Scope.provide(scope));
    yield* engine.preload;
    const events = yield* Stream.runCollect(engine.send('s', { text: 'Hi' }, 'c'));
    expect(events).toEqual([{ type: 'turn.started', data: {} }]);
    const ended = yield* Effect.flip(engine.end('s'));
    expect(ended).toBeInstanceOf(HistoryError);
    yield* Scope.close(scope, Exit.void);
    yield* Deferred.await(closed);
  }),
);

it.effect('a failed turn fails its stream with what failed it and how a model call failed', () =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>();
    const rejected = new Error('Context too long');
    const model = yield* make(
      engineLayer(closed, () =>
        Stream.concat(
          Stream.make({ type: 'turn.started', data: {} }),
          Stream.fail(new ModelError({ reason: 'rejected', status: 400, cause: rejected })),
        ),
      ),
    );
    const failure = yield* Effect.flip(Stream.runDrain(model.send('s', { text: 'Hi' }, 'c')));
    expect(failure).toEqual(
      new TurnFailed({ message: 'Context too long', reason: 'rejected', cause: rejected }),
    );

    const host = yield* make(
      engineLayer(closed, () => Stream.fail(new HostError({ cause: 'No game' }))),
    );
    const refused = yield* Effect.flip(Stream.runDrain(host.send('s', { text: 'Hi' }, 'c')));
    expect(refused).toEqual(new TurnFailed({ message: 'No game', cause: 'No game' }));
  }),
);

it.effect('interrupting the reader interrupts the turn', () =>
  Effect.gen(function* () {
    const closed = yield* Deferred.make<void>();
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const engine = yield* make(
      engineLayer(closed, () =>
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
          ),
        ),
      ),
    );
    const reading = yield* Effect.forkChild(Stream.runDrain(engine.send('s', { text: 'Hi' }, 'c')));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(reading);
    yield* Deferred.await(stopped);
    expect((yield* Fiber.await(reading))._tag).toBe('Failure');
  }),
);

it.effect('an engine that fails to build fails each turn, not the host', () =>
  Effect.gen(function* () {
    const engine = yield* make(Layer.effect(AgentEngine, Effect.die(new Error('Broken engine'))));
    const failure = yield* Effect.flip(Stream.runCollect(engine.send('s', { text: 'Hi' }, 'c')));
    expect(failure).toMatchObject({ _tag: 'TurnFailed', message: 'Broken engine' });
  }),
);

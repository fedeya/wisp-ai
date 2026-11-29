import { describe, expect, it } from '@effect/vitest';
import { Context, Deferred, Effect, Fiber, Layer, Option, Ref, Stream } from 'effect';
import * as ModelCatalog from '../../src/models/catalog.ts';
import { ModelConnections } from '../../src/models/connections.ts';
import { ChatGPTAuthError } from '#/auth';
import type { AccountModel } from '#/session';

const model: AccountModel = { slug: 'luna', displayName: 'Luna', efforts: [] };

/** Connections whose `models` runs `load`; nothing else is used by the catalog. */
const connectionsLayer = (load: Effect.Effect<AccountModel[], ChatGPTAuthError>) =>
  Layer.succeed(
    ModelConnections,
    ModelConnections.of({
      list: Effect.succeed([]),
      hasProvider: Effect.succeed(true),
      connected: () => Effect.succeed(true),
      provider: () => Effect.succeed('chatgpt'),
      selection: () => Effect.succeedNone,
      save: () => Effect.die('Unused'),
      remove: () => Effect.die('Unused'),
      models: load,
      prepare: () => Effect.die('Unused'),
      complete: () => Effect.die('Unused'),
      test: () => Effect.die('Unused'),
      discover: () => Effect.die('Unused'),
      forward: () => Effect.die('Unused'),
      changes: Stream.never,
    }),
  );

const catalogWith = (load: Effect.Effect<AccountModel[], ChatGPTAuthError>) =>
  ModelCatalog.layer.pipe(Layer.provide(connectionsLayer(load)));

describe('ModelCatalog', () => {
  it.effect('a refresh stores the models and emits them once', () =>
    Effect.gen(function* () {
      const catalog = yield* ModelCatalog.ModelCatalog;
      const changes = yield* catalog.changes.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* catalog.refresh;
      expect(yield* Fiber.join(changes)).toEqual([{ models: [model], error: Option.none() }]);
      expect(yield* catalog.current).toEqual({ models: [model], error: Option.none() });
    }).pipe(Effect.provide(catalogWith(Effect.succeed([model])))),
  );

  it.effect('a failed load empties the catalog and records why', () =>
    Effect.gen(function* () {
      const catalog = yield* ModelCatalog.ModelCatalog;
      yield* catalog.refresh;
      expect(yield* catalog.current).toEqual({
        models: [],
        error: Option.some('Could not load models for this ChatGPT account.'),
      });
    }).pipe(
      Effect.provide(
        catalogWith(
          Effect.fail(
            new ChatGPTAuthError({ message: 'Could not load models for this ChatGPT account.' }),
          ),
        ),
      ),
    ),
  );

  // A server built in a scope keeps running after the effect that built its services returns.
  it.effect('a refresh still loads after the layer that built the catalog is released', () =>
    Effect.gen(function* () {
      const catalog = yield* Effect.scoped(
        Layer.build(catalogWith(Effect.succeed([model]))).pipe(
          Effect.map((context) => Context.get(context, ModelCatalog.ModelCatalog)),
        ),
      );
      yield* catalog.refresh;
      expect((yield* catalog.current).models).toEqual([model]);
    }),
  );

  it.effect('refreshes made while a reload runs share it', () => {
    let loads = 0;
    return Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      return { release };
    }).pipe(
      Effect.flatMap(({ release }) =>
        Effect.gen(function* () {
          const catalog = yield* ModelCatalog.ModelCatalog;
          const first = yield* Effect.forkChild(catalog.refresh, { startImmediately: true });
          const second = yield* Effect.forkChild(catalog.refresh, { startImmediately: true });
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(first);
          yield* Fiber.join(second);
          expect(loads).toBe(1);
          // The next refresh loads again.
          yield* catalog.refresh;
          expect(loads).toBe(2);
        }).pipe(
          Effect.provide(
            catalogWith(
              Effect.suspend(() => {
                loads++;
                return Deferred.await(release).pipe(Effect.as([model]));
              }),
            ),
          ),
        ),
      ),
    );
  });
  it.effect('a reload asked while a reload runs loads again once it ends', () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const offered = yield* Ref.make<readonly AccountModel[]>([model]);
      const loads = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const catalog = yield* ModelCatalog.ModelCatalog;
        const running = yield* Effect.forkChild(catalog.refresh, { startImmediately: true });
        // The connections change while the first load reads them.
        yield* Ref.set(offered, []);
        const reload = yield* Effect.forkChild(catalog.reload, { startImmediately: true });
        const joined = yield* Effect.forkChild(catalog.refresh, { startImmediately: true });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(running);
        yield* Fiber.join(reload);
        yield* Fiber.join(joined);
        expect(yield* Ref.get(loads)).toBe(2);
        expect((yield* catalog.current).models).toEqual([]);
        // With nothing running, a reload loads once.
        yield* catalog.reload;
        expect(yield* Ref.get(loads)).toBe(3);
      }).pipe(
        Effect.provide(
          catalogWith(
            Ref.update(loads, (count) => count + 1).pipe(
              Effect.andThen(Ref.get(offered)),
              Effect.tap(() => Deferred.await(release)),
              Effect.map((models) => [...models]),
            ),
          ),
        ),
      );
    }),
  );
});

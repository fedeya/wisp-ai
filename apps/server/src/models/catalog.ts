// @effect-migrated
import {
  Context,
  Deferred,
  Effect,
  Layer,
  Option,
  Ref,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect';
import type { AccountModel } from '#/session';
import { errorMessage } from '#/platform/errors';
import { ModelConnections } from './connections.ts';

/** The models the player can choose, or why they could not be loaded. */
export interface CatalogState {
  readonly models: readonly AccountModel[];
  /** Why the last load failed; the catalog is then empty. */
  readonly error: Option.Option<string>;
}

/**
 * The account model catalog the addon shows, loaded from `ModelConnections`
 * when something asks for a refresh.
 */
export class ModelCatalog extends Context.Service<
  ModelCatalog,
  {
    readonly current: Effect.Effect<CatalogState>;
    /**
     * Each catalog a refresh stores, starting with the next one. Subscribe
     * before asking for the refresh whose result you need.
     */
    readonly changes: Stream.Stream<CatalogState>;
    /**
     * Reloads the catalog and waits for it. A call made while a reload runs
     * shares it. Never fails: a failure empties the catalog and records why.
     */
    readonly refresh: Effect.Effect<void>;
    /**
     * Reloads the catalog from the connections as they are now, as after they
     * changed, and waits for it: a reload already running read them before,
     * so another one follows it. Calls made meanwhile share that one.
     */
    readonly reload: Effect.Effect<void>;
  }
>()('@wisp/server/models/ModelCatalog') {}

const make = Effect.gen(function* () {
  const connections = yield* ModelConnections;
  const ref = yield* SubscriptionRef.make<CatalogState>({ models: [], error: Option.none() });
  // Settles when the reload in progress, if any, ends. It belongs to no scope:
  // the server keeps calling `refresh` after the layer that built it is done.
  const running = yield* Ref.make(Option.none<Deferred.Deferred<void>>());
  // Finding the reload in progress and starting one happen together.
  const starting = yield* Semaphore.make(1);
  // Whether the reload in progress has to run again once it ends.
  const again = yield* Ref.make(false);

  const load = connections.models.pipe(
    Effect.map((models): CatalogState => ({ models, error: Option.none() })),
    Effect.catch((error) =>
      Effect.succeed<CatalogState>({ models: [], error: Option.some(errorMessage(error)) }),
    ),
    Effect.flatMap((next) => SubscriptionRef.set(ref, next)),
    Effect.withSpan('ModelCatalog.load'),
  );

  // Loads until no change asked for another load meanwhile.
  const reloads: Effect.Effect<void> = Ref.set(again, false).pipe(
    Effect.andThen(load),
    Effect.andThen(Ref.get(again)),
    Effect.flatMap((more) => (more ? reloads : Effect.void)),
  );

  // The reload in progress, or a new one this call runs and the calls made meanwhile join.
  const claim = (fresh: boolean) =>
    starting.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(running);
        if (Option.isSome(current)) {
          if (fresh) {
            yield* Ref.set(again, true);
          }
          return { runs: false, done: current.value };
        }
        const done = yield* Deferred.make<void>();
        yield* Ref.set(running, Option.some(done));
        return { runs: true, done };
      }),
    );

  const start = (fresh: boolean) =>
    Effect.gen(function* () {
      const { runs, done } = yield* claim(fresh);
      if (!runs) {
        return yield* Deferred.await(done);
      }
      yield* reloads.pipe(
        Effect.ensuring(
          Ref.set(running, Option.none()).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
        ),
      );
    });

  return ModelCatalog.of({
    current: SubscriptionRef.get(ref),
    changes: SubscriptionRef.changes(ref).pipe(Stream.drop(1)),
    refresh: start(false).pipe(Effect.withSpan('ModelCatalog.refresh')),
    reload: start(true).pipe(Effect.withSpan('ModelCatalog.reload')),
  });
});

/** The account model catalog, loaded from the `ModelConnections` it is given. */
export const layer = Layer.effect(ModelCatalog, make);

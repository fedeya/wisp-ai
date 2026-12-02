// @effect-migrated
import { Effect, Layer, Option, Stream } from 'effect';
import { SessionState } from '#/session';
import { ModelCatalog } from './catalog.ts';
import { ModelConnections } from './connections.ts';

/**
 * Keeps the session's model catalog current: each catalog a refresh loads is
 * copied into `SessionState`, and the catalog refreshes once when the layer is
 * built, if a provider is connected, and each time the connections change.
 * Refreshes run beside it, in the layer's scope.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const session = yield* SessionState;
    const catalog = yield* ModelCatalog;
    const connections = yield* ModelConnections;
    const refresh = Effect.asVoid(Effect.forkScoped(catalog.refresh));
    // Subscribed before the first refresh starts, so its catalog is not missed.
    yield* catalog.changes.pipe(
      Stream.runForEach(({ models, error }) =>
        session.update((state) => ({
          ...state,
          modelCatalog: [...models],
          modelCatalogError: Option.getOrUndefined(error),
        })),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    // A reload running when they change read them before, so another follows it.
    yield* connections.changes.pipe(
      Stream.runForEach(() => Effect.asVoid(Effect.forkScoped(catalog.reload))),
      Effect.forkScoped({ startImmediately: true }),
    );
    if (yield* connections.hasProvider) {
      yield* refresh;
    }
  }),
);

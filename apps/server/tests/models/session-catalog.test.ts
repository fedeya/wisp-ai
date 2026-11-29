import { expect, it } from '@effect/vitest';
import { Context, Effect, Layer, PubSub, Ref, Stream } from 'effect';
import { catalogLayer, ModelConnections, sessionCatalogLayer } from '#/models';
import { SessionState, layer as sessionLayer } from '#/session';
import type { AccountModel } from '#/session';

const model = (slug: string): AccountModel => ({ slug, displayName: slug, efforts: [] });

/**
 * The session's catalog over connections whose models are `offered` and
 * whose changes are what `changed` publishes; `loads` counts the reloads.
 */
const services = Effect.gen(function* () {
  const changed = yield* PubSub.unbounded<void>();
  const offered = yield* Ref.make<readonly AccountModel[]>([]);
  const loads = yield* Ref.make(0);
  const connections = Layer.mock(ModelConnections, {
    hasProvider: Effect.succeed(false),
    models: Ref.update(loads, (count) => count + 1).pipe(
      Effect.andThen(Ref.get(offered)),
      Effect.map((models) => [...models]),
    ),
    changes: Stream.fromPubSub(changed),
  });
  const session = yield* Layer.build(
    sessionCatalogLayer.pipe(
      Layer.provideMerge(catalogLayer),
      Layer.provide(connections),
      Layer.provideMerge(sessionLayer),
    ),
  ).pipe(Effect.map(Context.get(SessionState)));
  return { changed, offered, loads, session };
});

it.effect('refreshes the catalog each time the connections change', () =>
  Effect.gen(function* () {
    const { changed, offered, loads, session } = yield* services;
    const settle = Effect.yieldNow.pipe(Effect.repeat({ times: 10 }));
    // No provider when the layer is built: nothing to load yet.
    yield* settle;
    expect(yield* Ref.get(loads)).toBe(0);
    yield* Ref.set(offered, [model('luna')]);
    yield* PubSub.publish(changed, undefined);
    yield* settle;
    expect(yield* Ref.get(loads)).toBe(1);
    expect((yield* session.get).modelCatalog).toEqual([model('luna')]);
  }),
);

import { expect, it } from '@effect/vitest';
import { Effect, Fiber, Ref } from 'effect';
import { TestClock } from 'effect/testing';
import { readLoadedItems, retriesItemLoading } from '../../src/game/item-loading.ts';

const loading = { status: 'available', data: { id: 4314, status: 'loading' } };
const loaded = { status: 'available', data: { id: 4314, status: 'available', name: 'Shoulders' } };

/** A read that answers `replies` in turn, then the last one again, and counts its calls. */
const reads = Effect.fnUntraced(function* (replies: readonly unknown[]) {
  const count = yield* Ref.make(0);
  const read = Ref.getAndUpdate(count, (n) => n + 1).pipe(
    Effect.map((n) => replies[Math.min(n, replies.length - 1)]),
  );
  return { read, count: Ref.get(count) };
});

it('only item reads wait for the client item cache', () => {
  expect(retriesItemLoading({ kind: 'reference', args: { kind: 'item', id: 1 } })).toBe(true);
  expect(retriesItemLoading({ kind: 'compare_items', args: { itemIds: [1] } })).toBe(true);
  expect(retriesItemLoading({ kind: 'gear_candidates', args: { itemIds: [1] } })).toBe(true);
  expect(retriesItemLoading({ kind: 'reference', args: { kind: 'spell', id: 1 } })).toBe(false);
  expect(retriesItemLoading({ kind: 'target', args: {} })).toBe(false);
});

it.effect('an uncached item is read again 400 ms later, until it loads', () =>
  Effect.gen(function* () {
    const { read, count } = yield* reads([loading, loaded]);
    const fiber = yield* Effect.forkChild(readLoadedItems(read));
    yield* TestClock.adjust('399 millis');
    expect(yield* count).toBe(1);
    yield* TestClock.adjust('1 millis');
    expect(yield* Fiber.join(fiber)).toEqual(loaded);
    expect(yield* count).toBe(2);
  }),
);

it.effect('comparisons retry when a candidate or equipped item is still loading', () =>
  Effect.gen(function* () {
    const pendingCompare = {
      data: { candidates: [{ item: loaded.data, comparisons: [{ equipped: loading.data }] }] },
    };
    const { read, count } = yield* reads([pendingCompare, { data: { candidates: [] } }]);
    const fiber = yield* Effect.forkChild(readLoadedItems(read));
    yield* TestClock.adjust('400 millis');
    expect(yield* Fiber.join(fiber)).toEqual({ data: { candidates: [] } });
    expect(yield* count).toBe(2);
  }),
);

it.effect('retries stop after 400, 800 and 1600 ms and return the latest reading', () =>
  Effect.gen(function* () {
    const { read, count } = yield* reads([loading]);
    const fiber = yield* Effect.forkChild(readLoadedItems(read));
    yield* TestClock.adjust('400 millis');
    expect(yield* count).toBe(2);
    yield* TestClock.adjust('800 millis');
    expect(yield* count).toBe(3);
    yield* TestClock.adjust('1599 millis');
    expect(yield* count).toBe(3);
    yield* TestClock.adjust('1 millis');
    expect(yield* Fiber.join(fiber)).toEqual(loading);
    expect(yield* count).toBe(4);
  }),
);

it.effect('loaded readings are returned without another addon request', () =>
  Effect.gen(function* () {
    const { read, count } = yield* reads([loaded]);
    expect(yield* readLoadedItems(read)).toEqual(loaded);
    expect(yield* count).toBe(1);
  }),
);

it.effect('gear rankings wait while candidates are still loading', () =>
  Effect.gen(function* () {
    const replies = [
      { data: { status: 'loading', items: [], loadingIds: [7] } },
      { data: { status: 'available', items: [{ id: 7 }] } },
    ];
    const { read, count } = yield* reads(replies);
    const fiber = yield* Effect.forkChild(readLoadedItems(read));
    yield* TestClock.adjust('400 millis');
    expect(yield* Fiber.join(fiber)).toEqual(replies[1]);
    expect(yield* count).toBe(2);
  }),
);

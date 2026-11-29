import { expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import { DuplicateRecordIdentity, syncRows } from '../src/sync-rows.ts';

interface Row {
  readonly id: string;
  readonly value: number;
}

const sync = (before: readonly Row[], after: readonly Row[]) => {
  const saved: Row[] = [];
  const removed: Row[] = [];
  const result = syncRows(
    before,
    after,
    (row) => row.id,
    (row) => saved.push(row),
    (row) => removed.push(row),
  );
  return { result, saved, removed };
};

it.effect('writes only the rows that changed', () =>
  Effect.gen(function* () {
    const { result, saved, removed } = sync(
      [
        { id: 'a', value: 1 },
        { id: 'b', value: 2 },
        { id: 'c', value: 3 },
      ],
      [
        { id: 'a', value: 1 },
        { id: 'b', value: 5 },
        { id: 'd', value: 4 },
      ],
    );
    yield* result;
    expect(saved).toEqual([
      { id: 'b', value: 5 },
      { id: 'd', value: 4 },
    ]);
    expect(removed).toEqual([{ id: 'c', value: 3 }]);
  }),
);

it.effect(
  'fails with DuplicateRecordIdentity and writes nothing when two rows share an identity',
  () =>
    Effect.gen(function* () {
      const { result, saved, removed } = sync(
        [{ id: 'a', value: 1 }],
        [
          { id: 'a', value: 2 },
          { id: 'a', value: 3 },
        ],
      );
      const error = yield* Effect.flip(result);
      expect(error).toBeInstanceOf(DuplicateRecordIdentity);
      expect(saved).toEqual([]);
      expect(removed).toEqual([]);
    }),
);

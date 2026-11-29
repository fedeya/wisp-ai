// @effect-migrated
import { isDeepStrictEqual } from 'node:util';
import { Effect, Schema } from 'effect';

/** Two rows of one table snapshot share an identity, so they cannot be told apart when syncing. */
export class DuplicateRecordIdentity extends Schema.TaggedError<DuplicateRecordIdentity>()(
  'DuplicateRecordIdentity',
  {},
) {}

/** Writes only the rows that changed between two snapshots of a table, keyed by identity. */
export const syncRows = Effect.fn('syncRows')(function* <T>(
  before: readonly T[],
  after: readonly T[],
  key: (row: T) => string,
  save: (row: T) => void,
  remove: (row: T) => void,
) {
  const old = new Map(before.map((row) => [key(row), row]));
  const next = new Map(after.map((row) => [key(row), row]));
  if (next.size !== after.length) {
    return yield* new DuplicateRecordIdentity();
  }
  for (const row of before) {
    if (!next.has(key(row))) {
      remove(row);
    }
  }
  for (const row of after) {
    if (!isDeepStrictEqual(old.get(key(row)), row)) {
      save(row);
    }
  }
});

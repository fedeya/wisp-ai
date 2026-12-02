// @effect-migrated
import { and, eq } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Schema } from 'effect';
import {
  MemoryEntry,
  MemoryKey,
  memoryTextLimit,
  SaveMemoryInput,
} from '@wisp/agent/contract/memory';
import type { MemoryEdit, MemorySlot } from '@wisp/agent/contract/memory';
import { CorruptRecord, decodeSkippingCorrupt } from '@wisp/db/corrupt-record';
import { memoryEntries, memoryScopes } from '@wisp/db/schema';
import { SqlDatabase } from '@wisp/db/sql-database';
import type { SqlOrm } from '@wisp/db/sql-database';
import { syncRows } from '@wisp/db/sync-rows';

const extensions = Schema.Record(Schema.String, Schema.Unknown);
export const StoredMemoryEntry = Schema.StructWithRest(MemoryEntry, [extensions]);

type MemoryScope = { readonly slot: MemorySlot; readonly owner: string };
type StoredMemoryEntry = typeof StoredMemoryEntry.Type;
type MemoryRow = typeof memoryEntries.$inferSelect;

class MemoryStorageError extends Schema.TaggedError<MemoryStorageError>()('MemoryStorageError', {
  operation: Schema.Literals(['read', 'write']),
  cause: Schema.Defect(),
}) {
  override get message() {
    return `Could not ${this.operation} saved memory`;
  }
}

class InvalidMemoryEdit extends Schema.TaggedError<InvalidMemoryEdit>()('InvalidMemoryEdit', {
  message: Schema.String,
}) {}

class MemoryQuotaExceeded extends Schema.TaggedError<MemoryQuotaExceeded>()(
  'MemoryQuotaExceeded',
  {},
) {
  override get message() {
    return 'Memory is full; remove or shorten outdated entries first';
  }
}

export class MemoryRepository extends Context.Service<
  MemoryRepository,
  {
    /** The scope's entries in their saved order; a damaged one is logged and left out. */
    readonly read: (scope: MemoryScope) => Effect.Effect<StoredMemoryEntry[], MemoryStorageError>;
    /**
     * Saves or removes an entry; answers the scope's entries. Saving over a
     * damaged entry fails with `CorruptRecord` and leaves it as it is; the
     * other damaged entries are kept.
     */
    readonly update: (
      scope: MemoryScope,
      edit: MemoryEdit,
    ) => Effect.Effect<
      StoredMemoryEntry[],
      MemoryStorageError | InvalidMemoryEdit | MemoryQuotaExceeded | CorruptRecord
    >;
  }
>()('@wisp/server/memory/MemoryRepository') {}

const inScope = ({ slot, owner }: MemoryScope) =>
  and(eq(memoryEntries.slot, slot), eq(memoryEntries.owner, owner));

const encodeEntries = (scope: MemoryScope, entries: readonly StoredMemoryEntry[]): MemoryRow[] =>
  entries.map(({ key, text, updatedAt, ...extra }, sortIndex) => ({
    ...scope,
    key,
    text,
    updatedAt,
    sortIndex,
    extras: JSON.stringify(extra),
  }));

/** A saved entry holds text a save accepts: 1 to `memoryTextLimit` characters. */
const decodeRow = Schema.decodeUnknownEffect(
  Schema.Struct({
    ...MemoryEntry.fields,
    text: SaveMemoryInput.fields.text,
    extras: Schema.fromJsonString(extensions),
  }),
);
/** A saved entry, checked as a save checks it; a damaged row fails with `CorruptRecord`. */
const decodeEntry = (row: MemoryRow) =>
  decodeRow(row).pipe(
    Effect.map(({ extras, ...entry }): StoredMemoryEntry => ({ ...extras, ...entry })),
    Effect.mapError(
      (cause) =>
        new CorruptRecord({
          table: 'memory_entries',
          key: `${row.slot}/${row.owner}/${row.key}`,
          cause,
        }),
    ),
  );
const isMemoryKey = Schema.is(MemoryKey);

/** Runs inside the legacy importer's transaction spanning all product data. */
export const importMemory = Effect.fn('MemoryRepository.import')(function* (
  db: SqlOrm,
  scope: MemoryScope,
  entries: readonly StoredMemoryEntry[],
  extras: string,
) {
  yield* db.insert(memoryScopes).values({ ...scope, extras });
  for (const row of encodeEntries(scope, entries)) yield* db.insert(memoryEntries).values(row);
});

/** Runs inside character adoption's transaction; existing GUID entries win. */
export const adoptMemoryOwner = Effect.fn('MemoryRepository.adoptOwner')(function* (
  db: SqlOrm,
  from: string,
  to: string,
) {
  const scope = yield* db
    .select()
    .from(memoryScopes)
    .where(and(eq(memoryScopes.slot, 'character'), eq(memoryScopes.owner, from)))
    .get();
  if (!scope) return;
  yield* db
    .insert(memoryScopes)
    .values({ ...scope, owner: to })
    .onConflictDoNothing();
  const entries = yield* db
    .select()
    .from(memoryEntries)
    .where(inScope({ slot: 'character', owner: from }));
  for (const entry of entries) {
    yield* db
      .insert(memoryEntries)
      .values({ ...entry, owner: to })
      .onConflictDoNothing();
  }
  // The foreign key cascades removal to the old scope's entries.
  yield* db
    .delete(memoryScopes)
    .where(and(eq(memoryScopes.slot, 'character'), eq(memoryScopes.owner, from)));
});

const textSize = (entries: readonly StoredMemoryEntry[]) =>
  entries.reduce((size, entry) => size + entry.text.length, 0);

export const layer = Layer.effect(
  MemoryRepository,
  Effect.gen(function* () {
    const { db } = yield* SqlDatabase;
    const select = (scope: MemoryScope) =>
      db
        .select()
        .from(memoryEntries)
        .where(inScope(scope))
        .orderBy(memoryEntries.sortIndex)
        .pipe(Effect.mapError((cause) => new MemoryStorageError({ operation: 'read', cause })));

    const read = Effect.fn('MemoryRepository.read')((scope: MemoryScope) =>
      select(scope).pipe(Effect.flatMap((rows) => decodeSkippingCorrupt(rows, decodeEntry))),
    );

    const update = Effect.fn('MemoryRepository.update')(function* (
      scope: MemoryScope,
      edit: MemoryEdit,
    ) {
      const { key } = edit;
      if (!isMemoryKey(key)) {
        return yield* new InvalidMemoryEdit({ message: 'Memory keys must be short identifiers' });
      }
      if (edit.operation === 'save' && (!edit.text.trim() || edit.text.length > memoryTextLimit)) {
        return yield* new InvalidMemoryEdit({
          message: 'Memory entries require 1–1000 characters',
        });
      }

      // The writable SQLite client uses BEGIN IMMEDIATE, so concurrent writers
      // cannot change this scope between the quota check and the write.
      return yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* select(scope);
            const decoded = yield* decodeSkippingCorrupt(rows, (row) =>
              decodeEntry(row).pipe(Effect.map((entry) => ({ row, entry }))),
            );
            const readable = new Set(decoded.map(({ row }) => row));
            const damaged = rows.filter((row) => !readable.has(row));
            const target = damaged.find((row) => row.key === key);
            if (target && edit.operation === 'save') {
              // A damaged entry is not written over: the save fails with its `CorruptRecord`.
              yield* decodeEntry(target);
            }
            const before = decoded.map(({ entry }) => entry);
            const entries = before.filter((entry) => entry.key !== key);
            if (edit.operation === 'save') {
              entries.push({
                key,
                text: edit.text.trim(),
                updatedAt: DateTime.formatIso(yield* DateTime.now),
              });
            }
            const size = textSize(entries);
            // Character adoption may leave a scope over quota; it can still be trimmed.
            const grows = entries.length > before.length || size > textSize(before);
            if (grows && (entries.length > 40 || size > 6000)) {
              return yield* new MemoryQuotaExceeded();
            }

            const changed: MemoryRow[] = [];
            const removed: MemoryRow[] = [];
            // A duplicate identity is a bug in the caller's snapshot, as the throw it replaces was.
            // Removing needs nothing from the row, so a damaged entry can be
            // removed; the other damaged rows are kept as they are.
            yield* syncRows(
              rows,
              [...encodeEntries(scope, entries), ...damaged.filter((row) => row !== target)],
              (row) => row.key,
              (row) => changed.push(row),
              (row) => removed.push(row),
            ).pipe(Effect.orDie);
            yield* db
              .insert(memoryScopes)
              .values({ ...scope, extras: '{}' })
              .onConflictDoNothing();
            for (const row of removed) {
              yield* db
                .delete(memoryEntries)
                .where(and(inScope(scope), eq(memoryEntries.key, row.key)));
            }
            for (const row of changed) {
              yield* db
                .insert(memoryEntries)
                .values(row)
                .onConflictDoUpdate({
                  target: [memoryEntries.slot, memoryEntries.owner, memoryEntries.key],
                  set: row,
                });
            }
            return entries;
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) => new MemoryStorageError({ operation: 'write', cause }),
            EffectDrizzleQueryError: (cause) =>
              new MemoryStorageError({ operation: 'write', cause }),
          }),
        );
    });

    return MemoryRepository.of({ read, update });
  }),
);

// @effect-migrated
import { and, eq } from 'drizzle-orm';
import { Clock, Context, Effect, Layer, PubSub, Schema, Stream } from 'effect';
import { panelContent, type Panel, type PanelInput } from '@wisp/agent/contract/panels';
import { decodeSkippingCorrupt } from '@wisp/db/corrupt-record';
import type { CorruptRecord } from '@wisp/db/corrupt-record';
import { SqlDatabase } from '@wisp/db/sql-database';
import type { SqlOrm } from '@wisp/db/sql-database';
import { panels } from '@wisp/db/schema';
import { syncRows } from '@wisp/db/sync-rows';
import { ProductImport } from '../migrations/product-json.ts';
import { errorMessage } from '#/platform/errors';
import { decodePanel, encodePanel, type PanelRow } from './panel-record.ts';
const decodePanelContent = Schema.decodeUnknownEffect(panelContent);

/** A panel change Wisp does not make: over the limit, or a panel that does not validate. */
export class PanelRejected extends Schema.TaggedError<PanelRejected>()('PanelRejected', {
  message: Schema.String,
}) {}

/** Reading or writing the saved panels failed. */
export class PanelStorageError extends Schema.TaggedError<PanelStorageError>()(
  'PanelStorageError',
  {
    operation: Schema.Literals(['read', 'write']),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not ${this.operation} saved panels`;
  }
}

/**
 * Each character's persistent panels, in the application database. Every
 * read answers from the database, so it sees what another writer changed,
 * such as a character's panels moving to its GUID key.
 */
export class PanelRepository extends Context.Service<
  PanelRepository,
  {
    /** Every character's panels, in their saved order. */
    readonly all: Effect.Effect<Panel[], PanelStorageError>;
    /** One character's panels, in their saved order. */
    readonly list: (characterKey: string) => Effect.Effect<Panel[], PanelStorageError>;
    /** Saves or removes a panel in a write transaction; answers the character's panels. */
    readonly mutate: (
      characterKey: string,
      input: PanelInput,
    ) => Effect.Effect<Panel[], PanelRejected | PanelStorageError | CorruptRecord>;
    /**
     * Each panel `mutate` saved or removed, from when the stream starts. What
     * another writer changed is announced by whoever changed it.
     */
    readonly changes: Stream.Stream<void>;
  }
>()('@wisp/server/panels/PanelRepository') {}

const readFailure = (cause: unknown) => new PanelStorageError({ operation: 'read', cause });
const writeFailure = (cause: unknown) =>
  Effect.fail(new PanelStorageError({ operation: 'write', cause }));

const make = Effect.gen(function* () {
  const { db } = yield* SqlDatabase;
  // The legacy JSON is imported before the repository uses its table.
  yield* ProductImport;
  const saved = yield* PubSub.unbounded<void>();

  /** The panel rows, of one character or of all, in their saved order. */
  const rows = (tx: SqlOrm, characterKey?: string) =>
    tx
      .select()
      .from(panels)
      .where(characterKey === undefined ? undefined : eq(panels.characterKey, characterKey))
      .orderBy(panels.sortIndex);

  /** The panels, of one character or of all; a damaged row is logged and left out. */
  const read = (characterKey?: string) =>
    rows(db, characterKey).pipe(
      Effect.mapError(readFailure),
      Effect.flatMap((saved) => decodeSkippingCorrupt(saved, decodePanel)),
    );

  /**
   * Writes only the rows that changed: `value` in its order, and the damaged
   * rows of `kept` as they are, so a change never removes a panel it could
   * not read.
   */
  const save = Effect.fnUntraced(function* (
    tx: SqlOrm,
    value: readonly Panel[],
    kept: readonly PanelRow[],
  ) {
    const changed: PanelRow[] = [];
    const removed: PanelRow[] = [];
    // A duplicate identity is a bug in the caller's snapshot, as the throw it replaces was.
    yield* syncRows(
      yield* tx.select().from(panels),
      [...value.map(encodePanel), ...kept],
      (row) => JSON.stringify([row.characterKey, row.id]),
      (row) => changed.push(row),
      (row) => removed.push(row),
    ).pipe(Effect.orDie);
    for (const row of removed) {
      yield* tx
        .delete(panels)
        .where(and(eq(panels.characterKey, row.characterKey), eq(panels.id, row.id)));
    }
    for (const row of changed) {
      yield* tx
        .insert(panels)
        .values(row)
        .onConflictDoUpdate({ target: [panels.characterKey, panels.id], set: row });
    }
  });

  const all = read().pipe(Effect.withSpan('PanelRepository.all'));

  const list = Effect.fn('PanelRepository.list')((characterKey: string) => read(characterKey));

  const mutate = Effect.fn('PanelRepository.mutate')(function* (
    characterKey: string,
    input: PanelInput,
  ) {
    if (input.operation !== 'save' && input.operation !== 'remove') {
      return yield* list(characterKey);
    }
    yield* db.$client
      .withTransaction(
        Effect.gen(function* () {
          const id = input.operation === 'save' ? input.panel.id : input.id;
          const isTarget = (row: PanelRow) => row.characterKey === characterKey && row.id === id;
          const current = yield* rows(db);
          const decoded = yield* decodeSkippingCorrupt(current, (row) =>
            decodePanel(row).pipe(Effect.map((panel) => ({ row, panel }))),
          );
          const readable = new Set(decoded.map(({ row }) => row));
          const damaged = current.filter((row) => !readable.has(row));
          const target = damaged.find(isTarget);
          if (target && input.operation === 'save') {
            // A damaged panel is not written over: the save fails with its `CorruptRecord`.
            yield* decodePanel(target);
          }
          const all = decoded.map(({ panel }) => panel);
          const previous = all.find((p) => p.characterKey === characterKey && p.id === id);
          const next = all.filter((p) => p !== previous);
          if (input.operation === 'save') {
            // Only new panels count against the limit, so panels merged past
            // it can still be edited.
            if (!previous && next.filter((p) => p.characterKey === characterKey).length >= 12) {
              return yield* new PanelRejected({
                message: 'Keep at most 12 panels per character',
              });
            }
            const content = yield* decodePanelContent(input.panel).pipe(
              Effect.mapError((cause) => new PanelRejected({ message: errorMessage(cause) })),
            );
            // Edits keep the key an adopted panel came from, so the addon can
            // still move its saved layout if it has not applied the move yet.
            const formerKey = previous?.formerKey;
            next.push({
              ...content,
              characterKey,
              updatedAt: yield* Clock.currentTimeMillis,
              ...(formerKey ? { formerKey } : {}),
            });
          }
          // Removing needs nothing from the row, so a damaged panel can be removed.
          yield* save(
            db,
            next,
            damaged.filter((row) => !isTarget(row)),
          );
        }),
      )
      .pipe(Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure));
    yield* PubSub.publish(saved, undefined);
    return yield* list(characterKey);
  });

  return PanelRepository.of({ all, list, mutate, changes: Stream.fromPubSub(saved) });
});

/**
 * The panel repository on the application database, once the legacy JSON is
 * imported. Rows are checked against the panel schema when read: a read
 * leaves a damaged one out and logs it, a change keeps it as it is, and
 * saving over it fails with `CorruptRecord`.
 */
export const layer = Layer.effect(PanelRepository, make);

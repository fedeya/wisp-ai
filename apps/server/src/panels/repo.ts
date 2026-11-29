// @effect-migrated
import { and, eq } from 'drizzle-orm';
import { Clock, Context, Effect, Layer, PubSub, Ref, Schema, Semaphore, Stream } from 'effect';
import { panelContent, type Panel, type PanelInput } from '@wisp/agent/contract/panels';
import { SqlDatabase } from '@wisp/db/sql-database';
import type { SqlOrm } from '@wisp/db/sql-database';
import { panels } from '@wisp/db/schema';
import { syncRows } from '@wisp/db/sync-rows';
import { ProductImport } from '../migrations/product-json.ts';
import type { ProductImportError } from '../migrations/product-json.ts';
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
 * Each character's persistent panels, in the application database. Reads
 * answer from a copy kept in memory, which every change replaces.
 */
export class PanelRepository extends Context.Service<
  PanelRepository,
  {
    /** Every character's panels, in their saved order. */
    readonly all: Effect.Effect<Panel[]>;
    readonly list: (characterKey: string) => Effect.Effect<Panel[]>;
    /** Saves or removes a panel, one change at a time; answers the character's panels. */
    readonly mutate: (
      characterKey: string,
      input: PanelInput,
    ) => Effect.Effect<Panel[], PanelRejected | PanelStorageError | ProductImportError>;
    /**
     * Re-reads the panels after another writer changed their rows: now, and
     * again after any change already in flight, which would otherwise restore
     * its own copy.
     */
    readonly refresh: Effect.Effect<void, PanelStorageError>;
    /**
     * Each panel `mutate` saved or removed, from when the stream starts. A
     * `refresh` is not included: what another writer changed is announced by
     * whoever changed it.
     */
    readonly changes: Stream.Stream<void>;
  }
>()('@wisp/server/panels/PanelRepository') {}

const readFailure = (cause: unknown) => new PanelStorageError({ operation: 'read', cause });
const writeFailure = (cause: unknown) =>
  Effect.fail(new PanelStorageError({ operation: 'write', cause }));

const make = Effect.gen(function* () {
  const { db } = yield* SqlDatabase;
  const products = yield* ProductImport;
  const scope = yield* Effect.scope;
  const changes = yield* Semaphore.make(1);
  const saved = yield* PubSub.unbounded<void>();

  const read = (tx: SqlOrm) =>
    tx
      .select()
      .from(panels)
      .orderBy(panels.sortIndex)
      .pipe(Effect.map((rows) => rows.map(decodePanel)));

  /** Writes only the rows that changed. */
  const save = Effect.fnUntraced(function* (tx: SqlOrm, value: readonly Panel[]) {
    const changed: PanelRow[] = [];
    const removed: PanelRow[] = [];
    // A duplicate identity is a bug in the caller's snapshot, as the throw it replaces was.
    yield* syncRows(
      yield* tx.select().from(panels),
      value.map(encodePanel),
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

  const copy = yield* Ref.make<Panel[]>([]);
  const load = products.run.pipe(
    Effect.andThen(read(db).pipe(Effect.mapError(readFailure))),
    Effect.flatMap((value) => Ref.set(copy, value)),
  );

  const list = Effect.fn('PanelRepository.list')((characterKey: string) =>
    Ref.get(copy).pipe(
      Effect.map((value) => value.filter((panel) => panel.characterKey === characterKey)),
    ),
  );

  const mutate = Effect.fn('PanelRepository.mutate')(function* (
    characterKey: string,
    input: PanelInput,
  ) {
    yield* changes.withPermit(
      Effect.gen(function* () {
        yield* products.run;
        const next = yield* db.$client
          .withTransaction(
            Effect.gen(function* () {
              const id =
                input.operation === 'save' ? input.panel.id : 'id' in input ? input.id : '';
              const all = yield* read(db);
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
              } else if (input.operation !== 'remove') {
                return yield* read(db);
              }
              yield* save(db, next);
              return next;
            }),
          )
          .pipe(Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure));
        yield* Ref.set(copy, next);
      }),
    );
    if (input.operation === 'save' || input.operation === 'remove') {
      yield* PubSub.publish(saved, undefined);
    }
    return yield* list(characterKey);
  });

  const refresh = Effect.gen(function* () {
    yield* Ref.set(copy, yield* read(db).pipe(Effect.mapError(readFailure)));
    // Nobody waits for the second read; a failure only leaves the copy from just now.
    yield* changes.withPermit(load).pipe(Effect.ignore, Effect.forkIn(scope));
  }).pipe(Effect.withSpan('PanelRepository.refresh'));

  yield* load;
  return PanelRepository.of({
    all: Ref.get(copy),
    list,
    mutate,
    refresh,
    changes: Stream.fromPubSub(saved),
  });
});

/** The panel repository on the application database; building it imports the legacy JSON. */
export const layer = Layer.effect(PanelRepository, make);

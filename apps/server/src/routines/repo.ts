// @effect-migrated
import { and, asc, desc, eq, lte, ne, or, sql } from 'drizzle-orm';
import {
  Array as Arr,
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  PubSub,
  Schema,
  Stream,
} from 'effect';
import { SecureRandom } from 'effect/crypto';
import {
  matchesRoutineEvent,
  type Routine,
  type RoutineEvent,
  type RoutineInput,
  type RoutineRun,
} from '@wisp/protocol/routines';
import { decodeSkippingCorrupt, logSkipped } from '@wisp/db/corrupt-record';
import type { CorruptRecord } from '@wisp/db/corrupt-record';
import { SqlDatabase } from '@wisp/db/sql-database';
import type { SqlOrm } from '@wisp/db/sql-database';
import { routineRuns, routines } from '@wisp/db/schema';
import { ProductImport } from '../migrations/product-json.ts';
import {
  decodeRoutine,
  decodeRun,
  encodeRoutine,
  encodeRun,
  type RoutineRow,
} from './routine-record.ts';

/** A routine change Wisp does not make: over the limit, or a routine that is gone. */
export class RoutineRejected extends Schema.TaggedError<RoutineRejected>()('RoutineRejected', {
  message: Schema.String,
}) {}

/** Reading or writing the saved routines failed. */
export class RoutineStorageError extends Schema.TaggedError<RoutineStorageError>()(
  'RoutineStorageError',
  {
    operation: Schema.Literals(['read', 'write']),
    cause: Schema.Defect(),
  },
) {
  override get message() {
    return `Could not ${this.operation} saved routines`;
  }
}

export interface RoutineHistoryOptions {
  readonly characterKey?: string;
  readonly routineId?: string;
  readonly includeSilent?: boolean;
  readonly limit?: number;
}

type PendingEvent = NonNullable<Routine['pending']>;

/** A due routine claimed for a run, with the event that made it due. */
export interface ClaimedRoutine {
  readonly routine: Routine;
  readonly run: RoutineRun;
  readonly event: PendingEvent;
  /** The summaries of its last three successful runs, oldest first. */
  readonly previous: readonly string[];
}

/** Each character's routines and their runs, in the application database. */
export class RoutineRepository extends Context.Service<
  RoutineRepository,
  {
    /** The routines in their saved order, of one character or of all. */
    readonly list: (characterKey?: string) => Effect.Effect<Routine[], RoutineStorageError>;
    /** The latest runs, oldest first: at most `limit` (200), silent ones included unless asked. */
    readonly history: (
      options?: RoutineHistoryOptions,
    ) => Effect.Effect<RoutineRun[], RoutineStorageError>;
    readonly getRun: (
      id: string,
      characterKey?: string,
    ) => Effect.Effect<Option.Option<RoutineRun>, RoutineStorageError>;
    /**
     * Saves, pauses, resumes or removes a routine; answers the character's
     * routines. Saving over, pausing or resuming a damaged routine fails with
     * `CorruptRecord` and leaves it as it is.
     */
    readonly mutate: (
      characterKey: string,
      input: RoutineInput,
      sourceChatId?: string,
    ) => Effect.Effect<Routine[], RoutineRejected | RoutineStorageError | CorruptRecord>;
    /** Marks the character's enabled routines that `event` triggers as pending. */
    readonly observe: (
      characterKey: string,
      event: RoutineEvent,
    ) => Effect.Effect<void, RoutineStorageError>;
    /** Claims the routine that is due first and starts its run. */
    readonly claim: (
      characterKey: string,
    ) => Effect.Effect<Option.Option<ClaimedRoutine>, RoutineStorageError>;
    /** Ends a run; a `once` routine that succeeded is paused. */
    readonly finish: (
      id: string,
      status: RoutineRun['status'],
      summary: string,
    ) => Effect.Effect<void, RoutineStorageError>;
    /** Drops a claimed run that was not started; the routine keeps its next time. */
    readonly skip: (id: string) => Effect.Effect<void, RoutineStorageError>;
    /** Drops a claimed run and leaves its event pending for the next claim. */
    readonly defer: (id: string, event: PendingEvent) => Effect.Effect<void, RoutineStorageError>;
    /**
     * Each routine `mutate` saved, paused, resumed or removed, and each one an
     * event `observe` left pending, from when the stream starts. The runs the
     * scheduler writes are not included: the chat each run opens or ends
     * changes the session with it.
     */
    readonly changes: Stream.Stream<void>;
  }
>()('@wisp/server/routines/RoutineRepository') {}

const interval = (triggers: Routine['triggers']) =>
  Math.min(
    ...triggers.filter((t) => t.kind === 'interval').map((t) => t.seconds * 1000),
    Number.MAX_SAFE_INTEGER / 2,
  );

const readFailure = (cause: unknown) => new RoutineStorageError({ operation: 'read', cause });
const writeFailure = (cause: unknown) =>
  Effect.fail(new RoutineStorageError({ operation: 'write', cause }));

/** Each saved routine of `rows` with its row; a damaged one is logged and left out. */
const decodeRows = (rows: readonly RoutineRow[]) =>
  decodeSkippingCorrupt(rows, (saved) =>
    decodeRoutine(saved).pipe(Effect.map((routine) => ({ saved, routine }))),
  );

/** The saved routine of `saved`, or none when it is damaged, which is logged. */
const decodeOrSkip = (saved: RoutineRow | undefined) =>
  saved === undefined
    ? Effect.succeedNone
    : decodeRoutine(saved).pipe(
        Effect.asSome,
        Effect.catchTag('CorruptRecord', (error) =>
          logSkipped(error).pipe(Effect.as(Option.none<Routine>())),
        ),
      );

/** The run's identity and start, from its columns, so a run whose other fields are damaged still ends. */
const runOf = (tx: SqlOrm, id: string) =>
  tx
    .select({
      characterKey: routineRuns.characterKey,
      routineId: routineRuns.routineId,
      startedAt: routineRuns.startedAt,
    })
    .from(routineRuns)
    .where(eq(routineRuns.id, id))
    .get();

const make = Effect.gen(function* () {
  const { db } = yield* SqlDatabase;
  // The legacy JSON is imported before the repository uses its tables.
  yield* ProductImport;
  const random = yield* SecureRandom.SecureRandom;
  const mutated = yield* PubSub.unbounded<void>();

  const list = Effect.fn('RoutineRepository.list')((characterKey?: string) =>
    db
      .select()
      .from(routines)
      .where(characterKey === undefined ? undefined : eq(routines.characterKey, characterKey))
      .orderBy(routines.sortIndex)
      .pipe(
        Effect.mapError(readFailure),
        Effect.flatMap((rows) => decodeSkippingCorrupt(rows, decodeRoutine)),
      ),
  );

  const history = Effect.fn('RoutineRepository.history')(
    ({ characterKey, routineId, includeSilent = true, limit = 200 }: RoutineHistoryOptions = {}) =>
      db
        .select()
        .from(routineRuns)
        .where(
          and(
            characterKey === undefined ? undefined : eq(routineRuns.characterKey, characterKey),
            routineId === undefined ? undefined : eq(routineRuns.routineId, routineId),
            includeSilent ? undefined : ne(routineRuns.status, 'no_tip'),
          ),
        )
        .orderBy(desc(routineRuns.sortIndex))
        .limit(Math.max(1, Math.min(200, Math.floor(limit))))
        .pipe(
          Effect.mapError(readFailure),
          Effect.flatMap((rows) => decodeSkippingCorrupt(rows.reverse(), decodeRun)),
        ),
  );

  const getRun = Effect.fn('RoutineRepository.getRun')((id: string, characterKey?: string) =>
    db
      .select()
      .from(routineRuns)
      .where(
        and(
          eq(routineRuns.id, id),
          characterKey === undefined ? undefined : eq(routineRuns.characterKey, characterKey),
        ),
      )
      .get()
      .pipe(
        Effect.mapError(readFailure),
        // A damaged run reads as missing, as it does in `history`.
        Effect.flatMap((row) => decodeSkippingCorrupt(row === undefined ? [] : [row], decodeRun)),
        Effect.map(Arr.head),
      ),
  );

  const row = (tx: SqlOrm, characterKey: string, id: string) =>
    tx
      .select()
      .from(routines)
      .where(and(eq(routines.characterKey, characterKey), eq(routines.id, id)))
      .get();

  const update = (tx: SqlOrm, saved: RoutineRow, value: Routine) =>
    tx
      .update(routines)
      .set(encodeRoutine(value, saved.sortIndex))
      .where(and(eq(routines.characterKey, saved.characterKey), eq(routines.id, saved.id)));

  /** The position after the last row of `table`. */
  const nextPosition = (tx: SqlOrm, table: typeof routines | typeof routineRuns) =>
    tx
      .select({ next: sql<number>`coalesce(max(${table.sortIndex}), -1) + 1` })
      .from(table)
      .get()
      .pipe(Effect.map((result) => Number(result?.next ?? 0)));

  /**
   * Runs `work` in a write transaction. The client takes the write lock when
   * it begins (`BEGIN IMMEDIATE`), as the synchronous store did.
   */
  const transact = <A, E>(work: (tx: SqlOrm) => Effect.Effect<A, E>) =>
    db.$client.withTransaction(work(db));

  const mutate = Effect.fn('RoutineRepository.mutate')(
    function* (characterKey: string, input: RoutineInput, sourceChatId?: string) {
      const now = yield* Clock.currentTimeMillis;
      const answer = yield* transact((tx) =>
        Effect.gen(function* () {
          if (input.operation === 'save') {
            const saved = yield* row(tx, characterKey, input.routine.id);
            // A damaged routine is not written over: the save fails with `CorruptRecord`.
            const old = saved && (yield* decodeRoutine(saved));
            if (!old && (yield* list(characterKey)).length >= 20) {
              return yield* new RoutineRejected({
                message: 'Keep at most 20 routines per character',
              });
            }
            const next: Routine = {
              ...input.routine,
              characterKey,
              sourceChatId: old?.sourceChatId || sourceChatId,
              enabled: old?.enabled ?? true,
              updatedAt: now,
              nextAt: now + interval(input.routine.triggers),
              lastStartedAt: old?.lastStartedAt,
            };
            const value = encodeRoutine(next, yield* nextPosition(tx, routines));
            yield* tx
              .insert(routines)
              .values(value)
              .onConflictDoUpdate({ target: [routines.characterKey, routines.id], set: value });
          } else if (['pause', 'resume', 'remove'].includes(input.operation) && 'id' in input) {
            const saved = yield* row(tx, characterKey, input.id);
            if (!saved) {
              return yield* new RoutineRejected({ message: 'Routine not found' });
            }
            if (input.operation === 'remove') {
              // Removing needs nothing from the row, so a damaged routine can be removed.
              yield* tx
                .delete(routines)
                .where(and(eq(routines.characterKey, characterKey), eq(routines.id, input.id)));
            } else {
              const routine = yield* decodeRoutine(saved);
              yield* update(tx, saved, {
                ...routine,
                enabled: input.operation === 'resume',
                pending: undefined,
                nextAt: now + interval(routine.triggers),
                updatedAt: now,
              });
            }
          }
          return yield* list(characterKey);
        }),
      );
      if (['save', 'pause', 'resume', 'remove'].includes(input.operation)) {
        yield* PubSub.publish(mutated, undefined);
      }
      return answer;
    },
    Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure),
  );

  const observe = Effect.fn('RoutineRepository.observe')(
    function* (characterKey: string, event: RoutineEvent) {
      const now = yield* Clock.currentTimeMillis;
      const marked = yield* transact((tx) =>
        Effect.gen(function* () {
          const rows = yield* tx
            .select()
            .from(routines)
            .where(and(eq(routines.characterKey, characterKey), eq(routines.enabled, true)));
          let count = 0;
          // A damaged routine is logged and left as it is; only valid ones are marked.
          for (const { saved, routine } of yield* decodeRows(rows)) {
            if (routine.triggers.some((t) => matchesRoutineEvent(t, event))) {
              yield* update(tx, saved, {
                ...routine,
                pending: { event: event.event, values: event.values, at: now },
              });
              count++;
            }
          }
          return count;
        }),
      );
      if (marked > 0) {
        yield* PubSub.publish(mutated, undefined);
      }
    },
    Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure),
  );

  const claim = Effect.fn('RoutineRepository.claim')(
    function* (characterKey: string) {
      const now = yield* Clock.currentTimeMillis;
      const id = 'routine-' + (yield* random.uuidV4());
      return yield* transact((tx) =>
        Effect.gen(function* () {
          const due = yield* tx
            .select()
            .from(routines)
            .where(
              and(
                eq(routines.characterKey, characterKey),
                eq(routines.enabled, true),
                or(
                  lte(routines.nextAt, now),
                  sql`json_type(${routines.content}, '$.pending') = 'object'`,
                ),
                sql`${now} - coalesce(json_extract(${routines.content}, '$.lastStartedAt'), 0) >= json_extract(${routines.content}, '$.cooldownSeconds') * 1000`,
              ),
            )
            .orderBy(
              asc(sql`json_extract(${routines.content}, '$.lastStartedAt')`),
              routines.sortIndex,
            );
          // The first due routine that is not damaged; a damaged one would otherwise
          // be picked again on every tick and hold the others back.
          const first = Arr.head(yield* decodeRows(due));
          if (Option.isNone(first)) {
            return Option.none<ClaimedRoutine>();
          }
          const { saved, routine } = first.value;
          const event = routine.pending || { event: 'interval', values: {}, at: now };
          const next = {
            ...routine,
            pending: undefined,
            lastStartedAt: now,
            nextAt: now + interval(routine.triggers),
          };
          yield* update(tx, saved, next);
          const run: RoutineRun = {
            id,
            routineId: routine.id,
            characterKey,
            title: routine.title,
            startedAt: now,
            event: event.event,
            status: 'running',
          };
          yield* tx
            .insert(routineRuns)
            .values(encodeRun(run, yield* nextPosition(tx, routineRuns)));
          const previous = yield* tx
            .select({ summary: routineRuns.summary })
            .from(routineRuns)
            .where(
              and(
                eq(routineRuns.characterKey, characterKey),
                eq(routineRuns.routineId, routine.id),
                eq(routineRuns.status, 'done'),
              ),
            )
            .orderBy(desc(routineRuns.sortIndex))
            .limit(3);
          return Option.some<ClaimedRoutine>({
            routine: next,
            run,
            event,
            previous: previous
              .reverse()
              .map((p) => p.summary)
              .filter((summary): summary is string => Boolean(summary)),
          });
        }),
      );
    },
    Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure),
  );

  const finish = Effect.fn('RoutineRepository.finish')(
    function* (id: string, status: RoutineRun['status'], summary: string) {
      const now = yield* Clock.currentTimeMillis;
      yield* transact((tx) =>
        Effect.gen(function* () {
          const run = yield* runOf(tx, id);
          if (!run) {
            return;
          }
          yield* tx
            .update(routineRuns)
            .set({ status, summary: summary.slice(0, 1500), finishedAt: now })
            .where(eq(routineRuns.id, id));
          const saved = yield* row(tx, run.characterKey, run.routineId);
          const routine = yield* decodeOrSkip(saved);
          if (
            status === 'done' &&
            saved &&
            Option.isSome(routine) &&
            routine.value.once &&
            routine.value.updatedAt <= run.startedAt
          ) {
            yield* update(tx, saved, { ...routine.value, enabled: false, pending: undefined });
          }
        }),
      );
    },
    Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure),
  );

  const skip = Effect.fn('RoutineRepository.skip')(
    (id: string) =>
      transact((tx) => tx.delete(routineRuns).where(eq(routineRuns.id, id))).pipe(Effect.asVoid),
    Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure),
  );

  const defer = Effect.fn('RoutineRepository.defer')(
    (id: string, event: PendingEvent) =>
      transact((tx) =>
        Effect.gen(function* () {
          const run = yield* runOf(tx, id);
          if (!run) {
            return;
          }
          const saved = yield* row(tx, run.characterKey, run.routineId);
          const routine = yield* decodeOrSkip(saved);
          if (saved && Option.isSome(routine) && routine.value.updatedAt <= run.startedAt) {
            yield* update(tx, saved, {
              ...routine.value,
              pending: routine.value.pending ?? event,
              lastStartedAt: undefined,
            });
          }
          yield* tx.delete(routineRuns).where(eq(routineRuns.id, id));
        }),
      ),
    Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure),
  );

  // Runs that were running when Wisp stopped can no longer finish.
  const startedAt = yield* Clock.currentTimeMillis;
  yield* transact((tx) =>
    tx
      .update(routineRuns)
      .set({ status: 'interrupted', finishedAt: startedAt })
      .where(eq(routineRuns.status, 'running')),
  ).pipe(Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], writeFailure));

  return RoutineRepository.of({
    list,
    history,
    getRun,
    mutate,
    observe,
    claim,
    finish,
    skip,
    defer,
    changes: Stream.fromPubSub(mutated),
  });
});

/**
 * The routine repository on the application database, once the legacy JSON is
 * imported (`ProductImport`). Building it marks the runs left running by a
 * previous Wisp as interrupted. Rows are checked against their schemas when
 * read: a read that lists them leaves a damaged one out and logs it, and a
 * change to a damaged routine other than removing it fails with `CorruptRecord`.
 */
export const layer = Layer.effect(RoutineRepository, make);

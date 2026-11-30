// @effect-migrated
import { and, asc, desc, eq, lte, ne, or, sql } from 'drizzle-orm';
import { Clock, Context, Effect, Layer, Option, PubSub, Schema, Stream } from 'effect';
import { SecureRandom } from 'effect/crypto';
import {
  matchesRoutineEvent,
  type Routine,
  type RoutineEvent,
  type RoutineInput,
  type RoutineRun,
} from '@wisp/protocol/routines';
import { SqlDatabase } from '@wisp/db/sql-database';
import type { SqlOrm } from '@wisp/db/sql-database';
import { routineRuns, routines } from '@wisp/db/schema';
import { ProductImport } from '../migrations/product-json.ts';
import type { ProductImportError } from '../migrations/product-json.ts';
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

type WriteError = RoutineStorageError | ProductImportError;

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
    /** Saves, pauses, resumes or removes a routine; answers the character's routines. */
    readonly mutate: (
      characterKey: string,
      input: RoutineInput,
      sourceChatId?: string,
    ) => Effect.Effect<Routine[], RoutineRejected | WriteError>;
    /** Marks the character's enabled routines that `event` triggers as pending. */
    readonly observe: (
      characterKey: string,
      event: RoutineEvent,
    ) => Effect.Effect<void, WriteError>;
    /** Claims the routine that is due first and starts its run. */
    readonly claim: (
      characterKey: string,
    ) => Effect.Effect<Option.Option<ClaimedRoutine>, WriteError>;
    /** Ends a run; a `once` routine that succeeded is paused. */
    readonly finish: (
      id: string,
      status: RoutineRun['status'],
      summary: string,
    ) => Effect.Effect<void, WriteError>;
    /** Drops a claimed run that was not started; the routine keeps its next time. */
    readonly skip: (id: string) => Effect.Effect<void, WriteError>;
    /** Drops a claimed run and leaves its event pending for the next claim. */
    readonly defer: (id: string, event: PendingEvent) => Effect.Effect<void, WriteError>;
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

const make = Effect.gen(function* () {
  const { db } = yield* SqlDatabase;
  const products = yield* ProductImport;
  const random = yield* SecureRandom.SecureRandom;
  const mutated = yield* PubSub.unbounded<void>();

  const list = Effect.fn('RoutineRepository.list')((characterKey?: string) =>
    db
      .select()
      .from(routines)
      .where(characterKey === undefined ? undefined : eq(routines.characterKey, characterKey))
      .orderBy(routines.sortIndex)
      .pipe(
        Effect.map((rows) => rows.map(decodeRoutine)),
        Effect.mapError(readFailure),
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
          Effect.map((rows) => rows.reverse().map(decodeRun)),
          Effect.mapError(readFailure),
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
        Effect.map((row) => Option.map(Option.fromUndefinedOr(row), decodeRun)),
        Effect.mapError(readFailure),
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
   * Runs `work` in a write transaction, after the legacy JSON import. The
   * client takes the write lock when it begins (`BEGIN IMMEDIATE`), as the
   * synchronous store did.
   */
  const transact = <A, E>(work: (tx: SqlOrm) => Effect.Effect<A, E>) =>
    products.run.pipe(Effect.andThen(db.$client.withTransaction(work(db))));

  const mutate = Effect.fn('RoutineRepository.mutate')(
    function* (characterKey: string, input: RoutineInput, sourceChatId?: string) {
      const now = yield* Clock.currentTimeMillis;
      const answer = yield* transact((tx) =>
        Effect.gen(function* () {
          if (input.operation === 'save') {
            const saved = yield* row(tx, characterKey, input.routine.id);
            const old = saved && decodeRoutine(saved);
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
              yield* tx
                .delete(routines)
                .where(and(eq(routines.characterKey, characterKey), eq(routines.id, input.id)));
            } else {
              yield* update(tx, saved, {
                ...decodeRoutine(saved),
                enabled: input.operation === 'resume',
                pending: undefined,
                nextAt: now + interval(decodeRoutine(saved).triggers),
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
          for (const saved of rows) {
            const routine = decodeRoutine(saved);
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
          const saved = yield* tx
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
            )
            .limit(1)
            .get();
          if (!saved) {
            return Option.none<ClaimedRoutine>();
          }
          const routine = decodeRoutine(saved);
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
          const run = yield* getRun(id);
          if (Option.isNone(run)) {
            return;
          }
          yield* tx
            .update(routineRuns)
            .set({ status, summary: summary.slice(0, 1500), finishedAt: now })
            .where(eq(routineRuns.id, id));
          const saved = yield* row(tx, run.value.characterKey, run.value.routineId);
          const routine = saved && decodeRoutine(saved);
          if (
            status === 'done' &&
            saved &&
            routine?.once &&
            routine.updatedAt <= run.value.startedAt
          ) {
            yield* update(tx, saved, { ...routine, enabled: false, pending: undefined });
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
          const run = yield* getRun(id);
          if (Option.isNone(run)) {
            return;
          }
          const saved = yield* row(tx, run.value.characterKey, run.value.routineId);
          const routine = saved && decodeRoutine(saved);
          if (saved && routine && routine.updatedAt <= run.value.startedAt) {
            yield* update(tx, saved, {
              ...routine,
              pending: routine.pending ?? event,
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
 * The routine repository on the application database. Building it imports the
 * legacy JSON and marks the runs left running by a previous Wisp as
 * interrupted.
 */
export const layer = Layer.effect(RoutineRepository, make);

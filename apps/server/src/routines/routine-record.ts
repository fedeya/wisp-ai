// @effect-migrated
import { Effect, Schema } from 'effect';
import { routineRun, savedRoutine } from '@wisp/protocol/routines';
import type { Routine, RoutineRun } from '@wisp/protocol/routines';
import { CorruptRecord } from '@wisp/db/corrupt-record';
import type { routines, routineRuns } from '@wisp/db/schema';

export type RoutineRow = typeof routines.$inferSelect;
export type RunRow = typeof routineRuns.$inferSelect;

/** Fields a newer Wisp may have saved; they are kept as they are. */
const extensions = Schema.Record(Schema.String, Schema.Unknown);
const decodeFields = Schema.decodeEffect(Schema.fromJsonString(extensions));
// Not strict, unlike the tool input: a row read back keeps the keys it was saved with.
const decodeSavedRoutine = Schema.decodeUnknownEffect(
  Schema.StructWithRest(savedRoutine, [extensions]),
);
const decodeSavedRun = Schema.decodeUnknownEffect(Schema.StructWithRest(routineRun, [extensions]));

export function encodeRoutine(
  { id, characterKey, title, enabled, nextAt, updatedAt, ...content }: Routine,
  sortIndex: number,
): RoutineRow {
  return {
    id,
    characterKey,
    title,
    enabled,
    nextAt,
    updatedAt,
    sortIndex,
    content: JSON.stringify(content),
  };
}

/** A saved routine, checked against `savedRoutine`; a damaged row fails with `CorruptRecord`. */
export const decodeRoutine = ({ sortIndex: _sortIndex, content, ...row }: RoutineRow) =>
  decodeFields(content).pipe(
    Effect.flatMap((fields): Effect.Effect<Routine, Schema.SchemaError> =>
      decodeSavedRoutine({ ...fields, ...row }),
    ),
    Effect.mapError(
      (cause) =>
        new CorruptRecord({ table: 'routines', key: `${row.characterKey}/${row.id}`, cause }),
    ),
  );

export function encodeRun(
  {
    id,
    characterKey,
    routineId,
    title,
    startedAt,
    finishedAt,
    event,
    status,
    summary,
    ...extras
  }: RoutineRun,
  sortIndex: number,
): RunRow {
  return {
    id,
    characterKey,
    routineId,
    title,
    startedAt,
    finishedAt: finishedAt ?? null,
    event,
    status,
    summary: summary ?? null,
    sortIndex,
    extras: JSON.stringify(extras),
  };
}

/** A saved run, checked against `routineRun`; a damaged row fails with `CorruptRecord`. */
export const decodeRun = ({ sortIndex: _sortIndex, extras, finishedAt, summary, ...row }: RunRow) =>
  decodeFields(extras).pipe(
    Effect.flatMap((fields): Effect.Effect<RoutineRun, Schema.SchemaError> =>
      decodeSavedRun({
        ...fields,
        ...row,
        ...(finishedAt === null ? {} : { finishedAt }),
        ...(summary === null ? {} : { summary }),
      }),
    ),
    Effect.mapError((cause) => new CorruptRecord({ table: 'routine_runs', key: row.id, cause })),
  );

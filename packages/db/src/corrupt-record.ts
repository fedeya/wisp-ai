// @effect-migrated
import { Array as Arr, Effect, Option, Predicate, Schema } from 'effect';

/** A saved row that does not decode with its schema; it is left in the database as it is. */
export class CorruptRecord extends Schema.TaggedError<CorruptRecord>()('CorruptRecord', {
  /** The table the row is in. */
  table: Schema.String,
  /** The row's identity in that table. */
  key: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message() {
    return `A saved row of ${this.table} is damaged (${this.key}); it was left as it is`;
  }
}

/** Logs a damaged row that a read skips, with the `storage.corrupt_record` event. */
export const logSkipped = (error: CorruptRecord) =>
  Effect.logWarning('Skipped a damaged saved row').pipe(
    Effect.annotateLogs({
      event: 'storage.corrupt_record',
      table: error.table,
      key: error.key,
      error: Predicate.isError(error.cause) ? error.cause.message : String(error.cause),
    }),
  );

/**
 * Decodes each row with `decode`, skipping and logging the damaged ones, so
 * one damaged row hides itself and not the others.
 */
export const decodeSkippingCorrupt = <Row, A, R>(
  rows: Iterable<Row>,
  decode: (row: Row) => Effect.Effect<A, CorruptRecord, R>,
) =>
  Effect.forEach(rows, (row) =>
    decode(row).pipe(
      Effect.asSome,
      Effect.catchTag('CorruptRecord', (error) =>
        logSkipped(error).pipe(Effect.as(Option.none<A>())),
      ),
    ),
  ).pipe(Effect.map(Arr.getSomes));

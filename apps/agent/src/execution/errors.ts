// @effect-migrated
import { Schema } from 'effect';
import { HostError } from '../contract/errors.ts';
import { ModelError } from '../models/errors.ts';
import { HistoryError } from '../session/session-history.ts';

/** Compacting a history on request did not produce a summary. */
export class CompactionFailed extends Schema.TaggedError<CompactionFailed>()(
  'CompactionFailed',
  {},
) {}

/** Why a turn failed: a host call, the model, or the session's log. */
export type TurnError = HostError | ModelError | HistoryError;

/** The error behind a turn's failure, as the bridge classifies it. */
export const turnCause = (failure: unknown) =>
  failure instanceof HostError || failure instanceof ModelError || failure instanceof HistoryError
    ? failure.cause
    : failure instanceof CompactionFailed
      ? new Error('Compaction failed.')
      : failure;

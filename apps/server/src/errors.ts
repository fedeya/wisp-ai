// @effect-migrated
import { Schema } from 'effect';
import { safeErrorMessage } from '@wisp/agent/contract/model-errors';
import { DesktopRequestError } from '@wisp/protocol/desktop-api';
export function errorMessage(error: unknown): string {
  // Tagged errors such as the agent's HostError carry no message of their own.
  if (error instanceof Error && !error.message && error.cause !== undefined) {
    return errorMessage(error.cause);
  }
  return safeErrorMessage(error instanceof Error ? error.message : String(error));
}

/**
 * Work the composition root still runs outside Effect failed. `cause` is what
 * it failed with, which `errorMessage` reports as before.
 */
export class HostOperationError extends Schema.TaggedError<HostOperationError>()(
  'HostOperationError',
  { cause: Schema.Defect() },
) {}

/** Refuses a Desktop API request with what `error` says: `{ error }` with status 400. */
export const refused = (error: unknown) =>
  new DesktopRequestError({ message: errorMessage(error) });

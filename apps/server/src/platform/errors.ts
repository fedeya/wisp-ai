// @effect-migrated
import { Schema } from 'effect';
import { DesktopRequestError } from '@wisp/protocol/desktop-api';

/** An error's text as the player and the logs may read it: no credentials, one line, at most 500 characters. */
export function safeErrorMessage(message: string): string {
  return message
    .replaceAll(/Bearer\s+[^\s"',}]+/gi, 'Bearer [redacted]')
    .replaceAll(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted token]')
    .replaceAll(/\s+/g, ' ')
    .slice(0, 500);
}

export function errorMessage(error: unknown): string {
  // Tagged errors such as the agent's HostError carry no message of their own.
  if (error instanceof Error && !error.message && error.cause !== undefined) {
    return errorMessage(error.cause);
  }
  return safeErrorMessage(error instanceof Error ? error.message : String(error));
}

/**
 * Work a domain did for the Desktop API failed. `cause` is what it failed
 * with, which `errorMessage` reports as it is.
 */
export class HostOperationError extends Schema.TaggedError<HostOperationError>()(
  'HostOperationError',
  { cause: Schema.Defect() },
) {}

/** Refuses a Desktop API request with what `error` says: `{ error }` with status 400. */
export const refused = (error: unknown) =>
  new DesktopRequestError({ message: errorMessage(error) });

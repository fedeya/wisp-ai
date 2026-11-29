// @effect-migrated allow=effectPromises: hostCall adapts the host's fetch
import { Effect, Option, Schema } from 'effect';

/**
 * A call to the engine's host failed: Wisp's content, the session's model
 * settings or the turn's tools. `cause` is the original error.
 */
export class HostError extends Schema.TaggedError<HostError>()('HostError', {
  cause: Schema.Defect(),
}) {}

/** Any value as JSON, or none when it has no JSON form (a cycle, a BigInt, a function). */
const asJson = Schema.encodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A failure as the model reads it: a `HostError` reads as the error it carries. */
export function errorText(error: unknown): string {
  if (error instanceof HostError) return errorText(error.cause);
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error === null || error === undefined) return 'The response failed.';
  return Option.getOrElse(asJson(error), () => 'The response failed.');
}

/** A host call: interrupting the fiber aborts `signal`. */
export const hostCall = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new HostError({ cause }) });

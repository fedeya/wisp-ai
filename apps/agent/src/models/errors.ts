// @effect-migrated allow=effectPromises: modelCall adapts the AI SDK's model calls
import { APICallError, RetryError } from 'ai';
import { Effect, Schema } from 'effect';

/**
 * The model call failed. `reason` says how, from the provider's HTTP status:
 *
 * - `rejected`: the provider refused the request itself (400, 413, 422), such
 *   as a history it will not take or one past its context window.
 * - `auth`: the credentials were refused (401, 403).
 * - `rate-limited`: 429, a rate or usage limit.
 * - `unavailable`: the provider failed (5xx).
 * - `other`: anything else, such as the network or a timeout.
 *
 * `cause` is the original error, which keeps its own code for the host.
 */
export class ModelError extends Schema.TaggedError<ModelError>()('ModelError', {
  reason: Schema.Literals(['rejected', 'auth', 'rate-limited', 'unavailable', 'other']),
  status: Schema.optionalKey(Schema.Number),
  cause: Schema.Defect(),
}) {}

function reasonFor(status: number | undefined): ModelError['reason'] {
  if (status === 400 || status === 413 || status === 422) return 'rejected';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate-limited';
  if (status !== undefined && status >= 500) return 'unavailable';
  return 'other';
}

/** A model call's error as a `ModelError`; retried calls report their last attempt. */
export function modelError(cause: unknown) {
  const last = RetryError.isInstance(cause) ? cause.lastError : cause;
  const status = APICallError.isInstance(last) ? last.statusCode : undefined;
  return status === undefined
    ? new ModelError({ reason: 'other', cause: last })
    : new ModelError({ reason: reasonFor(status), status, cause: last });
}

/** A model call: interrupting the fiber aborts `signal`. */
export const modelCall = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: modelError });

// @effect-migrated
import { Predicate, Schema } from 'effect';
import type { TurnFailed } from '@wisp/agent/engine';
import { ChatGPTAuthError } from '#/auth';
import { modelFailureKinds } from '#/telemetry';
import type { ModelFailureKind } from '#/telemetry';

export function httpFailureKind(status: number): ModelFailureKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 413 || status === 422) return 'bad_request';
  if (status >= 500) return 'provider_error';
  return 'http_other';
}

/** Undefined when the request was abandoned by the agent rather than failed. */
export function thrownFailureKind(error: unknown): ModelFailureKind | undefined {
  const name = error instanceof Error || error instanceof DOMException ? error.name : '';
  if (name === 'TimeoutError') return 'timeout';
  if (name === 'AbortError') return undefined;
  if (error instanceof ChatGPTAuthError) return 'auth';
  // fetch rejects with a TypeError when the provider cannot be reached.
  if (error instanceof TypeError) return 'network';
  return 'wisp_rejected';
}

/**
 * The proxy refused or could not send a model request. The agent reads
 * `message`; `kind` says why for chat telemetry, unless the agent abandoned it.
 */
export class ModelProxyFailure extends Schema.TaggedError<ModelProxyFailure>()(
  'ModelProxyFailure',
  {
    message: Schema.String,
    kind: Schema.optional(Schema.Literals(modelFailureKinds)),
  },
) {}

const isProxyFailure = Schema.is(ModelProxyFailure);

/** How many causes deep a turn's error is searched for the model request's failure. */
const searchedCauses = 8;

/**
 * Why the model request behind a failed turn failed, read from the error the
 * turn failed with: the proxy's refusal says it, a provider's answer says it
 * with its status, and a model call that broke on the network or its deadline
 * says that. A turn that failed for another reason names none.
 */
export function turnFailureKind(
  failed: Pick<TurnFailed, 'reason' | 'cause'>,
): ModelFailureKind | undefined {
  let link: unknown = failed.cause;
  for (let depth = 0; depth < searchedCauses && link !== undefined; depth++) {
    if (isProxyFailure(link)) return link.kind;
    if (Predicate.hasProperty(link, 'statusCode') && Predicate.isNumber(link.statusCode)) {
      return httpFailureKind(link.statusCode);
    }
    link = Predicate.hasProperty(link, 'cause') ? link.cause : undefined;
  }
  if (failed.reason === undefined) return undefined;
  const kind = thrownFailureKind(failed.cause);
  return kind === 'network' || kind === 'timeout' ? kind : undefined;
}

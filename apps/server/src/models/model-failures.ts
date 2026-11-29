// @effect-migrated
import { Clock, Context, Effect, Layer, Option, Ref } from 'effect';
import { Headers } from 'effect/http';
import { MODEL_SESSION_HEADER } from '@wisp/agent/contract/agent-rpc';
import { ChatGPTAuthError } from '#/auth';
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
export function thrownFailureKind(
  error: unknown,
  signal?: AbortSignal,
): ModelFailureKind | undefined {
  if (signal?.aborted) return undefined;
  const name = error instanceof Error || error instanceof DOMException ? error.name : '';
  if (name === 'TimeoutError') return 'timeout';
  if (name === 'AbortError') return undefined;
  if (error instanceof ChatGPTAuthError) return 'auth';
  // fetch rejects with a TypeError when the provider cannot be reached.
  if (error instanceof TypeError) return 'network';
  return 'wisp_rejected';
}

/** The agent session a proxied model request belongs to, when the agent named it. */
export function requestSession(headers: Headers.Headers) {
  const value = Option.getOrUndefined(Headers.get(headers, MODEL_SESSION_HEADER));
  return value !== undefined && /^[\w-]{1,128}$/.test(value) ? value : undefined;
}

const keptSessions = 256;

/** The latest failure of a session, stamped with `Clock.monotonicTimeNanos`. */
interface Failure {
  readonly kind: ModelFailureKind;
  readonly at: bigint;
}

/**
 * The latest model failure of each agent session. A chat runs one turn at a time on
 * its own session, so a failure seen since the turn started is that turn's.
 */
export interface ModelFailuresService {
  /** Keeps `kind` as the session's latest failure; nothing without a session or a failure. */
  readonly record: (
    session: string | undefined,
    kind: ModelFailureKind | undefined,
  ) => Effect.Effect<void>;
  /** The session's latest failure at or after `since`, a reading of `Clock.monotonicTimeNanos`. */
  readonly since: (
    session: string | undefined,
    since: bigint,
  ) => Effect.Effect<ModelFailureKind | undefined>;
}

const build = (latest: Ref.Ref<ReadonlyMap<string, Failure>>): ModelFailuresService => ({
  record: Effect.fn('ModelFailures.record')(function* (session, kind) {
    if (!session || !kind) return;
    const at = yield* Clock.monotonicTimeNanos;
    yield* Ref.update(latest, (failures) => {
      const next = new Map(failures);
      next.delete(session);
      next.set(session, { kind, at });
      if (next.size > keptSessions) {
        const oldest = next.keys().next();
        if (!oldest.done) next.delete(oldest.value);
      }
      return next;
    });
  }),
  since: Effect.fn('ModelFailures.since')(function* (session, since) {
    const failure = session ? (yield* Ref.get(latest)).get(session) : undefined;
    return failure && failure.at >= since ? failure.kind : undefined;
  }),
});

/** A model failures service with no failure recorded yet. */
export const make = Effect.map(Ref.make<ReadonlyMap<string, Failure>>(new Map()), build);

/**
 * The latest model failure of each session: the in-process agent's model
 * requests record it, and the turn runner reads it to say why a turn failed.
 */
export class ModelFailures extends Context.Service<ModelFailures, ModelFailuresService>()(
  '@wisp/server/models/ModelFailures',
) {}

/** No failure recorded yet. */
export const layer = Layer.effect(ModelFailures, make);

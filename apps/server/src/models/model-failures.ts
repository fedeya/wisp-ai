// @effect-migrated
import { Option } from 'effect';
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

/**
 * The latest model failure of each agent session. A chat runs one turn at a time on
 * its own session, so a failure seen since the turn started is that turn's.
 */
export class ModelFailures {
  private latest = new Map<string, { kind: ModelFailureKind; at: number }>();
  record(session: string | undefined, kind: ModelFailureKind | undefined) {
    if (!session || !kind) return;
    this.latest.delete(session);
    this.latest.set(session, { kind, at: performance.now() });
    if (this.latest.size > keptSessions) {
      const oldest = this.latest.keys().next();
      if (!oldest.done) this.latest.delete(oldest.value);
    }
  }
  /** The session's latest failure at or after `since` (performance.now()). */
  since(session: string | undefined, since: number) {
    const failure = session ? this.latest.get(session) : undefined;
    return failure && failure.at >= since ? failure.kind : undefined;
  }
}

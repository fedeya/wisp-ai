import { Effect } from 'effect';
import type { ModelRequest } from '../src/contract/agent-rpc.ts';
import { HostError } from '../src/contract/errors.ts';
import { connectionModel } from '../src/models/connection-model.ts';
import type { ConnectionModelOptions, ModelSend } from '../src/models/connection-model.ts';

/** The global `fetch`, which the tests stub to read what a model sends. */
const post = (url: string, request: ModelRequest, signal: AbortSignal) =>
  fetch(url, { method: 'POST', headers: request.headers, body: request.body, signal });

/** Sends each model request to `origin` with `fetch`, so a test can read it there. */
export const fetchSend =
  (origin: string): ModelSend =>
  (request) =>
    Effect.tryPromise({
      try: (signal) => post(origin + request.path, request, signal),
      catch: (cause) => new HostError({ cause }),
    });

/** A connection's model, made outside a fiber. */
export const testModel = (options: ConnectionModelOptions) =>
  Effect.runSync(connectionModel(options));

/** A web search switch that is always `enabled`. */
export const searchEnabled = (enabled: boolean) => Effect.succeed(enabled);

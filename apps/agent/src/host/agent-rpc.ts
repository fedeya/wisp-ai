import { Effect } from 'effect';
import {
  rpcRequests,
  rpcResponses,
  type RpcEndpoint,
  type RpcInput,
  type RpcOutput,
} from '../contract/agent-rpc.ts';
import { HostError, hostCall } from '../execution/engine-errors.ts';
import { agentHost } from './agent-host.ts';
export function bridgeOrigin() {
  return new URL(agentHost()?.origin || process.env.WOW_BRIDGE_URL || 'http://127.0.0.1:43187')
    .origin;
}
function bridgeToken() {
  return agentHost()?.token ?? process.env.WOW_BRIDGE_TOKEN;
}

/** What the bridge answered: its JSON, or the text of its error. */
type Answer =
  | { readonly ok: true; readonly json: unknown }
  | { readonly ok: false; readonly text: string };

/** Posts `body` to the bridge at `endpoint` and reads the answer, until `signal` aborts. */
const post = (endpoint: RpcEndpoint, body: string, signal: AbortSignal): Promise<Answer> =>
  fetch(bridgeOrigin() + '/' + endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + bridgeToken(),
    },
    body,
    signal,
  }).then((res) =>
    res.ok
      ? res.json().then((json: unknown): Answer => ({ ok: true, json }))
      : res.text().then((text): Answer => ({ ok: false, text })),
  );

const hostError = (cause: unknown) => new HostError({ cause });

// Each endpoint's parser typed by its own output, so a generic `K` picks one without a cast.
const rpcParsers: { [K in RpcEndpoint]: { parse: (input: unknown) => RpcOutput<K> } } =
  rpcResponses;

/**
 * Asks the bridge at `endpoint`. It fails when the request or the answer does
 * not match its schema, when the bridge answers with an error (`cause` is an
 * `Error` with its text), or when the request fails, is interrupted or runs
 * past `timeoutMs`.
 */
export const agentRPC = Effect.fn('agentRPC')(function* <K extends RpcEndpoint>(
  endpoint: K,
  data: RpcInput<K>,
  timeoutMs = 35_000,
) {
  const body = yield* Effect.try({
    try: () => JSON.stringify(rpcRequests[endpoint].parse(data)),
    catch: hostError,
  });
  const answer = yield* hostCall((signal) =>
    post(endpoint, body, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])),
  );
  if (!answer.ok) {
    return yield* hostError(new Error(answer.text));
  }
  return yield* Effect.try({
    try: () => rpcParsers[endpoint].parse(answer.json),
    catch: hostError,
  });
});

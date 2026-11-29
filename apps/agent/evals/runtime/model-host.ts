// @effect-migrated allow=effectPromises,fetchCalls: the evals reach the eval bridge's model server, another process, with fetch
import { Effect, Schema } from 'effect';
import { ModelHost, selectedModel } from '../../src/contract/agent-rpc.ts';
import { HostError, hostCall } from '../../src/execution/engine-errors.ts';

/** Where the eval bridge serves its models, and the token it takes. */
export interface EvalModels {
  readonly origin: string;
  readonly token: string;
}

/** What the bridge's model proxy answers when it fails before the provider answers. */
const ModelErrorBody = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) });
const decodeModelError = Schema.decodeUnknownEffect(ModelErrorBody);
const decodeSelected = Schema.decodeUnknownEffect(selectedModel);
const hostError = (cause: unknown) => new HostError({ cause });

/**
 * The models of the eval bridge (`apps/server/src/evals/bridge.ts`), over
 * HTTP: `GET /session-model` and its model proxy, which uses the evals'
 * ChatGPT sign-in.
 */
export const evalModelHost = ({ origin, token }: EvalModels) =>
  ModelHost.of({
    selected: (session) =>
      hostCall((signal) =>
        fetch(origin + '/session-model?session=' + encodeURIComponent(session), {
          headers: { authorization: 'Bearer ' + token },
          signal,
        }),
      ).pipe(
        Effect.flatMap((response) =>
          response.ok
            ? hostCall(() => response.json())
            : hostCall(() => response.text()).pipe(
                Effect.flatMap((text) =>
                  Effect.fail(
                    hostError(
                      Error(text || 'Could not load model settings for this conversation.'),
                    ),
                  ),
                ),
              ),
        ),
        Effect.flatMap((body) => decodeSelected(body).pipe(Effect.mapError(hostError))),
      ),
    send: ({ path, headers, body }) =>
      hostCall((signal) => {
        const authorized = new Headers(headers);
        authorized.set('authorization', 'Bearer ' + token);
        return fetch(origin + path, { method: 'POST', headers: authorized, body, signal });
      }).pipe(
        Effect.flatMap((response) =>
          response.headers.has('x-wisp-model-error')
            ? hostCall(() => response.json()).pipe(
                Effect.flatMap((json) => decodeModelError(json).pipe(Effect.mapError(hostError))),
                Effect.flatMap(({ error }) => Effect.fail(hostError(Error(error.message)))),
              )
            : Effect.succeed(response),
        ),
      ),
  });

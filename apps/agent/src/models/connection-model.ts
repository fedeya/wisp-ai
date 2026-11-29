// @effect-migrated allow=effectRuns: the AI SDK calls the model's fetch and its middleware's transformParams with Promises, so each runs on the context captured when the model was made
import { createProviderModel } from './providers.ts';
import { createOpenAI } from '@ai-sdk/openai';
import { wrapLanguageModel } from 'ai';
import type { LanguageModelV4, SharedV4ProviderOptions } from '@ai-sdk/provider';
import { Effect, Schema } from 'effect';
import { HttpIncomingMessage, HttpServerRequest } from 'effect/http';
import type { HostError } from '../contract/errors.ts';
import { normalizeModelError } from '../contract/model-errors.ts';
import { MODEL_ORIGIN, MODEL_SESSION_HEADER } from '../contract/agent-rpc.ts';
import type { ModelRequest, SelectedModel } from '../contract/agent-rpc.ts';
import { subscriptionCallOptions, filterWebSearch } from './model-tools.ts';
import { applyModelReasoning } from './reasoning.ts';
import { withAnthropicCache } from './prompt-cache.ts';

/** A connection's model without its provider or model ID: the session's settings are broken. */
export class InvalidConnectionModel extends Schema.TaggedError<InvalidConnectionModel>()(
  'InvalidConnectionModel',
  { message: Schema.String },
) {}

/** The AI SDK asked for a URL outside the model's own routes on the host. */
class UnsupportedModelRoute extends Schema.TaggedError<UnsupportedModelRoute>()(
  'UnsupportedModelRoute',
  { message: Schema.String },
) {}

/** The AI SDK's request could not be read: `cause` is what `Request` failed with. */
class UnreadableModelRequest extends Schema.TaggedError<UnreadableModelRequest>()(
  'UnreadableModelRequest',
  { cause: Schema.Defect() },
) {}

/** The AI SDK aborted the request; `reason` is its signal's. */
class ModelRequestAborted extends Schema.TaggedError<ModelRequestAborted>()('ModelRequestAborted', {
  reason: Schema.Defect(),
}) {}

type TransportError =
  | HostError
  | UnsupportedModelRoute
  | UnreadableModelRequest
  | ModelRequestAborted;

/**
 * `effect` for the AI SDK's callbacks, which reject as `fetch` does: with the
 * signal's reason once it aborted, else with what the host or `Request`
 * failed with. Those become the defect a Promise of it rejects with.
 */
const asRejection = <A>(effect: Effect.Effect<A, TransportError>) =>
  effect.pipe(
    Effect.catchTags({
      HostError: (error) => Effect.die(error.cause),
      UnreadableModelRequest: (error) => Effect.die(error.cause),
      ModelRequestAborted: (error) => Effect.die(error.reason),
    }),
  );

/** Fails with the signal's reason once it aborts, which interrupts what it races. */
const aborted = (signal: AbortSignal) =>
  Effect.callback<never, ModelRequestAborted>((resume) => {
    const abort = () => {
      const reason: unknown = signal.reason;
      resume(Effect.fail(new ModelRequestAborted({ reason })));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', abort));
  });

/** Sends a model request to the host and answers its response. */
export type ModelSend = (request: ModelRequest) => Effect.Effect<Response, HostError>;

/**
 * The AI SDK model for `selected`, whose requests reach only the host. Its
 * fetch and middleware run on the context of the fiber that made it.
 */
export const connectionModel = Effect.fnUntraced(function* (
  selected: SelectedModel,
  send: ModelSend,
  webSearchEnabled: Effect.Effect<boolean, HostError>,
  cacheKey?: string,
  sessionId?: string,
): Effect.fn.Return<LanguageModelV4, InvalidConnectionModel> {
  const { provider, modelId } = selected;
  if (selected.connectionId && (!provider || !modelId)) {
    return yield* new InvalidConnectionModel({ message: 'Invalid connection model settings.' });
  }
  const nativeModel =
    selected.connectionId && provider && modelId ? { provider, modelId } : undefined;
  const native = nativeModel !== undefined;
  const baseURL = native
    ? `${MODEL_ORIGIN}/model/connections/${selected.connectionId}`
    : MODEL_ORIGIN + '/model';
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const run = <A>(effect: Effect.Effect<A, TransportError>, signal?: AbortSignal) =>
    runPromise(asRejection(effect), signal ? { signal } : undefined);

  // Native adapters only reach the host, never a provider. Real API keys stay
  // in the bridge's OS vault, including during compaction calls.
  const transport = Effect.fnUntraced(function* (
    input: Parameters<typeof fetch>[0],
    init: RequestInit | undefined,
  ) {
    const request = yield* Effect.try({
      try: () => new Request(input, init),
      catch: (cause) => new UnreadableModelRequest({ cause }),
    });
    const url = new URL(request.url);
    if (url.origin !== MODEL_ORIGIN || !url.href.startsWith(baseURL + '/')) {
      return yield* new UnsupportedModelRoute({ message: 'Unsupported model route' });
    }
    const headers = new Headers(request.headers);
    headers.delete('authorization');
    headers.delete('x-api-key');
    headers.delete('x-goog-api-key');
    if (sessionId) {
      headers.set(MODEL_SESSION_HEADER, sessionId);
    }
    // Read as a server reads a request, without a server's body limit.
    const body = yield* HttpServerRequest.fromWeb(request).text.pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, undefined),
      Effect.mapError((error) => new UnreadableModelRequest({ cause: error.cause })),
    );
    const signal = init?.signal ?? undefined;
    const sending = send({ path: url.pathname + url.search, headers, body });
    const sent = yield* signal ? Effect.raceFirst(sending, aborted(signal)) : sending;
    // Like a fetch body, the response fails with the signal's reason once it aborts.
    const response =
      signal && sent.body
        ? new Response(sent.body.pipeThrough(new TransformStream(), { signal }), sent)
        : sent;
    return native ? response : yield* normalizeModelError(response);
  });
  const options = {
    apiKey: 'wisp-host',
    baseURL,
    fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => run(transport(input, init)),
  };
  const model = nativeModel
    ? createProviderModel(nativeModel.provider, nativeModel.modelId, options)
    : createOpenAI(options).responses(selected.model);
  // The subscription offers web search unless the host says it can't; a connection only when it can.
  const searchable = native
    ? selected.webSearchAvailable === true
    : selected.webSearchAvailable !== false;
  const searching = searchable ? webSearchEnabled : Effect.succeed(false);
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v4',
      transformParams: ({ params }) =>
        run(
          Effect.map(searching, (enabled) => {
            if (!nativeModel) {
              return filterWebSearch(
                subscriptionCallOptions(withCacheKey(params, cacheKey)),
                enabled,
              );
            }
            let next = applyModelReasoning(params, nativeModel.provider, selected.effort);
            if (nativeModel.provider === 'openai') {
              next = withCacheKey(next, cacheKey);
            }
            if (nativeModel.provider === 'anthropic' && cacheKey) {
              next = { ...next, prompt: withAnthropicCache(next.prompt) };
            }
            if (nativeModel.provider === 'openai' || nativeModel.provider === 'xai') {
              const namespace = nativeModel.provider;
              next = {
                ...next,
                providerOptions: {
                  ...next.providerOptions,
                  [namespace]: { ...next.providerOptions?.[namespace], store: false },
                },
              };
            }
            return filterWebSearch(next, enabled);
          }),
          params.abortSignal,
        ),
    },
  });
});

// OpenAI routes requests that share a prompt_cache_key to the same cache, so
// every step of a long tool loop can reuse the conversation's cached prefix.
function withCacheKey<T extends { providerOptions?: SharedV4ProviderOptions }>(
  params: T,
  cacheKey: string | undefined,
): T {
  if (!cacheKey) {
    return params;
  }
  return {
    ...params,
    providerOptions: {
      ...params.providerOptions,
      openai: { promptCacheKey: cacheKey, ...params.providerOptions?.openai },
    },
  };
}

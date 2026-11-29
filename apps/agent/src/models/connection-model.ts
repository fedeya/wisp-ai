import { createProviderModel } from './providers.ts';
import { createOpenAI } from '@ai-sdk/openai';
import { wrapLanguageModel } from 'ai';
import type { LanguageModelV4, SharedV4ProviderOptions } from '@ai-sdk/provider';
import { Effect } from 'effect';
import { normalizeModelError } from '../contract/model-errors.ts';
import { MODEL_ORIGIN, MODEL_SESSION_HEADER } from '../contract/agent-rpc.ts';
import type { ModelRequest, SelectedModel } from '../contract/agent-rpc.ts';
import { subscriptionCallOptions, filterWebSearch } from './model-tools.ts';
import { applyModelReasoning } from './reasoning.ts';
import { withAnthropicCache } from './prompt-cache.ts';

/** The provider and model of a connection's native model; a connection without them is misconfigured. */
function nativeTarget(selected: SelectedModel) {
  const { provider, modelId } = selected;
  if (!provider || !modelId) {
    throw Error('Invalid connection model settings.');
  }
  return { provider, modelId };
}

/**
 * Sends a model request to the host and answers its response, or rejects as
 * `fetch` does: with the signal's reason once it aborted, else with why.
 */
export type ModelSend = (
  request: ModelRequest,
  signal: AbortSignal | undefined,
) => Promise<Response>;

export function connectionModel(
  selected: SelectedModel,
  send: ModelSend,
  webSearchEnabled: (signal?: AbortSignal) => Promise<boolean>,
  cacheKey?: string,
  sessionId?: string,
): LanguageModelV4 {
  const nativeModel = selected.connectionId ? nativeTarget(selected) : undefined;
  const native = nativeModel !== undefined;
  const baseURL = native
    ? `${MODEL_ORIGIN}/model/connections/${selected.connectionId}`
    : MODEL_ORIGIN + '/model';
  // Native adapters only reach the host, never a provider. Real API keys stay
  // in the bridge's OS vault, including during compaction calls.
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== MODEL_ORIGIN || !url.href.startsWith(baseURL + '/')) {
      throw Error('Unsupported model route');
    }
    const headers = new Headers(request.headers);
    headers.delete('authorization');
    headers.delete('x-api-key');
    headers.delete('x-goog-api-key');
    if (sessionId) {
      headers.set(MODEL_SESSION_HEADER, sessionId);
    }
    const { signal } = init ?? {};
    const sent = await send(
      { path: url.pathname + url.search, headers, body: await request.text() },
      signal ?? undefined,
    );
    // Like a fetch body, the response fails with the signal's reason once it aborts.
    const response =
      signal && sent.body
        ? new Response(sent.body.pipeThrough(new TransformStream(), { signal }), sent)
        : sent;
    return native ? response : Effect.runPromise(normalizeModelError(response));
  };
  const options = { apiKey: 'wisp-host', baseURL, fetch: transport };
  const model = nativeModel
    ? createProviderModel(nativeModel.provider, nativeModel.modelId, options)
    : createOpenAI(options).responses(selected.model);
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: 'v4',
      transformParams: async ({ params }) => {
        if (!nativeModel) {
          return filterWebSearch(
            subscriptionCallOptions(withCacheKey(params, cacheKey)),
            selected.webSearchAvailable !== false && (await webSearchEnabled(params.abortSignal)),
          );
        }
        params = applyModelReasoning(params, nativeModel.provider, selected.effort);
        if (nativeModel.provider === 'openai') {
          params = withCacheKey(params, cacheKey);
        }
        if (nativeModel.provider === 'anthropic' && cacheKey) {
          params = { ...params, prompt: withAnthropicCache(params.prompt) };
        }
        if (nativeModel.provider === 'openai' || nativeModel.provider === 'xai') {
          const namespace = nativeModel.provider;
          params = {
            ...params,
            providerOptions: {
              ...params.providerOptions,
              [namespace]: { ...params.providerOptions?.[namespace], store: false },
            },
          };
        }
        return filterWebSearch(
          params,
          selected.webSearchAvailable === true && (await webSearchEnabled(params.abortSignal)),
        );
      },
    },
  });
}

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

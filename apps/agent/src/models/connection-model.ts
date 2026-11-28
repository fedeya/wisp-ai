import { createProviderModel } from './providers.ts';
import { createOpenAI } from '@ai-sdk/openai';
import { wrapLanguageModel } from 'ai';
import type { SharedV4ProviderOptions } from '@ai-sdk/provider';
import { Effect, Schema } from 'effect';
import { normalizeModelError } from '../contract/model-errors.ts';
import { MODEL_SESSION_HEADER, type SelectedModel } from '../contract/agent-rpc.ts';
import { subscriptionCallOptions, filterWebSearch } from './model-tools.ts';
import { applyModelReasoning } from './reasoning.ts';
import { withAnthropicCache } from './prompt-cache.ts';

const ModelErrorBody = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) });

/** The provider and model of a connection's native model; a connection without them is misconfigured. */
function nativeTarget(selected: SelectedModel) {
  const { provider, modelId } = selected;
  if (!provider || !modelId) {
    throw Error('Invalid connection model settings.');
  }
  return { provider, modelId };
}

export function connectionModel(
  selected: SelectedModel,
  origin: string,
  token: string,
  webSearchEnabled: (signal?: AbortSignal) => Promise<boolean>,
  cacheKey?: string,
  sessionId?: string,
) {
  const nativeModel = selected.connectionId ? nativeTarget(selected) : undefined;
  const native = nativeModel !== undefined;
  const baseURL = native
    ? `${origin}/model/connections/${selected.connectionId}`
    : origin + '/model';
  // Native adapters only see the authenticated loopback transport. Real API
  // keys stay in the bridge's OS vault, including during compaction calls.
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    );
    if (url.origin !== origin || !url.href.startsWith(baseURL + '/')) {
      throw Error('Unsupported model route');
    }
    const headers = new Headers(init?.headers);
    headers.delete('x-api-key');
    headers.delete('x-goog-api-key');
    headers.set('authorization', 'Bearer ' + token);
    if (sessionId) {
      headers.set(MODEL_SESSION_HEADER, sessionId);
    }
    const response = await fetch(input, { ...init, headers });
    if (response.headers.has('x-wisp-model-error')) {
      const body = Schema.decodeUnknownSync(ModelErrorBody)(await response.json());
      throw Error(body.error.message);
    }
    return native ? response : Effect.runPromise(normalizeModelError(response));
  };
  const options = { apiKey: 'wisp-loopback', baseURL, fetch: transport };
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

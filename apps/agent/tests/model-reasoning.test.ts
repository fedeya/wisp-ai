import { afterEach, expect, test, vi } from 'vitest';

import { fetchSend, searchEnabled, testModel } from './model-send.ts';
import { modelReasoningEfforts } from '../src/models/reasoning.ts';

import type { ProviderId } from '@wisp/protocol/providers';
import { Schema } from 'effect';
import { at, defined, numberAt } from './support.ts';

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
afterEach(() => vi.unstubAllGlobals());
async function request(provider: ProviderId, modelId: string, effort: string, stream = false) {
  let body: Schema.Json | undefined;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    body = decodeJson(String(init.body));
    throw Error('Captured native request');
  });
  const model = testModel({
    selected: {
      model: 'test',
      modelId,
      provider,
      connectionId: '35302f8c-128a-48fb-98a1-9eb03bb71f72',
      effort,
    },
    send: fetchSend('http://127.0.0.1:43187'),
    webSearchEnabled: searchEnabled(false),
  });
  const options = {
    prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hello' }] }],
  };
  await expect(stream ? model.doStream(options) : model.doGenerate(options)).rejects.toThrow(
    'Captured native request',
  );
  return defined(body);
}
test('model catalogs expose supported reasoning choices without applying them to unknown models', () => {
  expect(modelReasoningEfforts('openai', 'gpt-5.4')).toContain('xhigh');
  expect(modelReasoningEfforts('openai', 'gpt-4.1')).toEqual([]);
  expect(modelReasoningEfforts('anthropic', 'claude-sonnet-4-6')).toEqual([
    'none',
    'low',
    'medium',
    'high',
  ]);
  expect(modelReasoningEfforts('anthropic', 'claude-opus-4-6')).toContain('max');
  expect(modelReasoningEfforts('google', 'gemini-2.5-pro')).not.toContain('none');
  expect(modelReasoningEfforts('google', 'gemini-2.5-flash')).toContain('none');
  expect(modelReasoningEfforts('moonshotai', 'kimi-k2.5')).toEqual(['none', 'enabled']);
  expect(modelReasoningEfforts('moonshotai', 'kimi-k2.7-code')).toEqual([]);
  expect(modelReasoningEfforts('minimax', 'MiniMax-M2.5')).toEqual([]);
  expect(modelReasoningEfforts('gateway', 'anthropic/claude-sonnet-4.6')).toContain('high');
  for (const provider of ['openai', 'anthropic', 'google', 'xai', 'compatible', 'groq'] as const) {
    expect(modelReasoningEfforts(provider, 'unknown-test-model')).toEqual([]);
  }
});
test.each([false, true])(
  'native reasoning is encoded for generate/stream (stream=%s)',
  async (stream) => {
    expect(at(await request('openai', 'gpt-5.4', 'high', stream), 'reasoning', 'effort')).toBe(
      'high',
    );
    const claude = await request('anthropic', 'claude-sonnet-4-6', 'high', stream);
    expect(at(claude, 'thinking', 'type')).toBe('adaptive');
    expect(at(claude, 'output_config', 'effort')).toBe('high');
    expect(
      at(await request('anthropic', 'claude-sonnet-4-6', 'none', stream), 'thinking', 'type'),
    ).toBe('disabled');
    const gemini = await request('google', 'gemini-3-flash-preview', 'low', stream);
    expect(at(gemini, 'generationConfig', 'thinkingConfig', 'thinkingLevel')).toBe('low');
    expect(
      at(
        await request('google', 'gemini-2.5-flash', 'none', stream),
        'generationConfig',
        'thinkingConfig',
        'thinkingBudget',
      ),
    ).toBe(0);
    const deepseek = await request('deepseek', 'deepseek-flash', 'max', stream);
    expect(at(deepseek, 'thinking', 'type')).toBe('enabled');
    expect(at(deepseek, 'reasoning_effort')).toBe('max');
    expect(
      at(await request('deepseek', 'deepseek-flash', 'none', stream), 'thinking', 'type'),
    ).toBe('disabled');
    expect(at(await request('xai', 'grok-4.6', 'xhigh', stream), 'reasoning', 'effort')).toBe(
      'xhigh',
    );
    expect(
      at(await request('groq', 'openai/gpt-oss-120b', 'low', stream), 'reasoning_effort'),
    ).toBe('low');
    expect(
      at(await request('groq', 'qwen/qwen3.6-27b', 'enabled', stream), 'reasoning_effort'),
    ).toBe('default');
    expect(
      at(await request('mistral', 'magistral-small-latest', 'enabled', stream), 'reasoning_effort'),
    ).toBe('high');
    expect(
      at(await request('moonshotai', 'kimi-k2.5', 'enabled', stream), 'thinking', 'type'),
    ).toBe('enabled');
    expect(at(await request('moonshotai', 'kimi-k2.5', 'none', stream), 'thinking', 'type')).toBe(
      'disabled',
    );
    expect(
      at(await request('minimax', 'MiniMax-M3.1', 'high', stream), 'output_config', 'effort'),
    ).toBe('high');
    expect(at(await request('zai', 'glm-4.7', 'enabled', stream), 'thinking', 'type')).toBe(
      'enabled',
    );
    const glmOff = await request('zai', 'glm-4.7', 'none', stream);
    expect(at(glmOff, 'thinking', 'type')).toBe('disabled');
    expect(at(glmOff, 'reasoning_effort')).toBeUndefined();
    expect(at(await request('zai', 'glm-5.2', 'max', stream), 'reasoning_effort')).toBe('max');
    expect(
      at(await request('openrouter', 'openai/gpt-5.4', 'high', stream), 'reasoning', 'effort'),
    ).toBe('high');
    expect(at(await request('gateway', 'openai/gpt-5.4', 'high', stream), 'reasoning')).toBe(
      'high',
    );
  },
);
test('budget-based providers use different native token budgets for low and high', async () => {
  for (const [provider, modelId, read] of [
    [
      'anthropic',
      'claude-sonnet-4-5',
      (body: Schema.Json) => numberAt(body, 'thinking', 'budget_tokens'),
    ],
    [
      'google',
      'gemini-2.5-flash',
      (body: Schema.Json) => numberAt(body, 'generationConfig', 'thinkingConfig', 'thinkingBudget'),
    ],
    [
      'cohere',
      'command-a-reasoning-08-2025',
      (body: Schema.Json) => numberAt(body, 'thinking', 'token_budget'),
    ],
    ['alibaba', 'qwen-plus', (body: Schema.Json) => numberAt(body, 'thinking_budget')],
  ] as const) {
    expect(read(await request(provider, modelId, 'high'))).toBeGreaterThan(
      read(await request(provider, modelId, 'low')),
    );
  }
});
test.each(['cerebras', 'togetherai', 'deepinfra', 'baseten', 'compatible', 'fireworks'] as const)(
  '%s passes supported effort to the native chat adapter',
  async (provider) => {
    const id =
      provider === 'fireworks'
        ? 'accounts/fireworks/models/gpt-oss-120b'
        : provider === 'cerebras' || provider === 'compatible'
          ? 'gpt-oss-120b'
          : 'openai/gpt-oss-120b';
    expect(at(await request(provider, id, 'high'), 'reasoning_effort')).toBe('high');
  },
);
test('provider default omits explicit reasoning configuration', async () => {
  for (const [provider, id] of [
    ['openai', 'gpt-5.4'],
    ['anthropic', 'claude-sonnet-4-6'],
    ['google', 'gemini-2.5-flash'],
    ['openrouter', 'openai/gpt-5.4'],
  ] as const) {
    const body = await request(provider, id, 'provider-default');
    expect(at(body, 'reasoning')).toBeUndefined();
    expect(at(body, 'thinking')).toBeUndefined();
    expect(at(body, 'generationConfig', 'thinkingConfig')).toBeUndefined();
  }
});
test.each([
  ['subscription', undefined],
  ['native openai', 'openai'],
] as const)('%s requests carry the conversation prompt cache key', async (_name, provider) => {
  let body: Schema.Json | undefined;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    body = decodeJson(String(init.body));
    throw Error('Captured request');
  });
  const model = testModel({
    selected: provider
      ? {
          model: 'test',
          modelId: 'gpt-5.4',
          provider,
          connectionId: '35302f8c-128a-48fb-98a1-9eb03bb71f72',
          effort: 'provider-default',
        }
      : { model: 'gpt-5.4', effort: 'provider-default' },
    send: fetchSend('http://127.0.0.1:43187'),
    webSearchEnabled: searchEnabled(false),
    cacheKey: 'wisp-conversation',
  });
  await expect(
    model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    }),
  ).rejects.toThrow('Captured request');
  expect(at(body, 'prompt_cache_key')).toBe('wisp-conversation');
});
test('model requests name their agent session for the bridge, not the provider', async () => {
  const sessions: (string | null)[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sessions.push(new Headers(init.headers).get('x-wisp-session'));
    throw Error('Captured native request');
  });
  const options = {
    prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Hello' }] }],
  };
  for (const sessionId of ['eve-session-test', undefined]) {
    const model = testModel({
      selected: {
        model: 'test',
        modelId: 'claude-sonnet-4-6',
        provider: 'anthropic',
        connectionId: '35302f8c-128a-48fb-98a1-9eb03bb71f72',
        effort: 'provider-default',
      },
      send: fetchSend('http://127.0.0.1:43187'),
      webSearchEnabled: searchEnabled(false),
      sessionId,
    });
    await expect(model.doGenerate(options)).rejects.toThrow('Captured native request');
  }
  expect(sessions).toEqual(['eve-session-test', null]);
});

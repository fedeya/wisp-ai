import { expect, test } from 'vitest';

import { Result } from 'effect';
import { chooseChatModel } from '../src/chat/chat-model.ts';

const choose = (...args: Parameters<typeof chooseChatModel>) =>
  Result.getOrThrow(chooseChatModel(...args));

test('API chats preserve provider defaults, allow reverting, and reject unsupported efforts', () => {
  const catalog = [
    {
      slug: 'api',
      displayName: 'API',
      efforts: ['provider-default', 'low', 'high'],
      defaultEffort: 'provider-default',
    },
  ];
  expect(choose(catalog, 'api').effort).toBe('provider-default');
  expect(choose(catalog, 'api', 'high').effort).toBe('high');
  expect(choose(catalog, 'api', 'provider-default').effort).toBe('provider-default');
  expect(() => choose(catalog, 'api', 'medium')).toThrow('supported effort');
});

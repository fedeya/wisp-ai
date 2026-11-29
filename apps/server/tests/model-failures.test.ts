import { expect, test } from 'vitest';
import {
  httpFailureKind,
  ModelProxyFailure,
  thrownFailureKind,
  turnFailureKind,
} from '../src/models/model-failures.ts';
import { ChatGPTAuthError } from '../src/auth/index.ts';

test('provider HTTP statuses map to fixed failure kinds', () => {
  expect([400, 401, 403, 404, 409, 413, 422, 429, 500, 503].map(httpFailureKind)).toEqual([
    'bad_request',
    'auth',
    'auth',
    'not_found',
    'http_other',
    'bad_request',
    'bad_request',
    'rate_limited',
    'provider_error',
    'provider_error',
  ]);
});

test('thrown proxy errors are classified without reading their messages', () => {
  expect(thrownFailureKind(new DOMException('Private', 'TimeoutError'))).toBe('timeout');
  expect(thrownFailureKind(new TypeError('fetch failed'))).toBe('network');
  expect(thrownFailureKind(new ChatGPTAuthError({ message: 'Private account' }))).toBe('auth');
  expect(thrownFailureKind(new Error('Choose a configured model.'))).toBe('wisp_rejected');
  // Abandoned by the agent, not failed.
  expect(thrownFailureKind(new DOMException('Private', 'AbortError'))).toBeUndefined();
});

test('a failed turn says why its model request failed, read from its causes', () => {
  const refused = new ModelProxyFailure({ message: 'Private', kind: 'wisp_rejected' });
  // The proxy's refusal says it, however deep the AI SDK wrapped it.
  expect(turnFailureKind({ reason: 'other', cause: refused })).toBe('wisp_rejected');
  expect(
    turnFailureKind({ reason: 'other', cause: new Error('Wrapped', { cause: refused }) }),
  ).toBe('wisp_rejected');
  // An abandoned request names none.
  expect(
    turnFailureKind({ reason: 'other', cause: new ModelProxyFailure({ message: 'Private' }) }),
  ).toBeUndefined();
  // A provider's answer says it with its status.
  const answered = Object.assign(new Error('Too Many Requests'), { statusCode: 429 });
  expect(turnFailureKind({ reason: 'rate-limited', cause: answered })).toBe('rate_limited');
  // A model call that broke on its deadline or the network.
  const timedOut = new DOMException('Private', 'TimeoutError');
  expect(turnFailureKind({ reason: 'other', cause: timedOut })).toBe('timeout');
  expect(turnFailureKind({ reason: 'other', cause: new TypeError('terminated') })).toBe('network');
  expect(turnFailureKind({ reason: 'other', cause: new Error('Private') })).toBeUndefined();
  // A turn that failed for another reason, such as a tool's host call, names none.
  expect(turnFailureKind({ cause: timedOut })).toBeUndefined();
  expect(turnFailureKind({ cause: 'No game' })).toBeUndefined();
});

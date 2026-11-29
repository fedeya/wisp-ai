import { it } from '@effect/vitest';
import { Clock, Effect } from 'effect';
import { Headers } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, test } from 'vitest';
import {
  httpFailureKind,
  make,
  requestSession,
  thrownFailureKind,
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
  // The agent abandoning a request is not a failure.
  expect(thrownFailureKind(new DOMException('Private', 'AbortError'))).toBeUndefined();
  expect(thrownFailureKind(new TypeError('x'), AbortSignal.abort())).toBeUndefined();
});

test('request sessions are read from the session header', () => {
  expect(requestSession(Headers.fromInput({ 'x-wisp-session': 'eve-1' }))).toBe('eve-1');
  expect(requestSession(Headers.fromInput({ 'X-Wisp-Session': 'eve-2' }))).toBe('eve-2');
  expect(
    requestSession(Headers.fromInput({ 'x-wisp-session': 'not a session id' })),
  ).toBeUndefined();
  expect(requestSession(Headers.empty)).toBeUndefined();
});

it.effect('failures are kept per session and only count from a given time', () =>
  Effect.gen(function* () {
    const failures = yield* make;
    yield* TestClock.adjust('5 millis');
    yield* failures.record('eve-1', 'not_found');
    yield* failures.record('eve-2', undefined);
    yield* failures.record(undefined, 'auth');
    expect(yield* failures.since('eve-1', 0n)).toBe('not_found');
    expect(yield* failures.since('eve-2', 0n)).toBeUndefined();
    expect(yield* failures.since(undefined, 0n)).toBeUndefined();
    // A mark taken at the failure's own time still counts it; a later mark does not.
    expect(yield* failures.since('eve-1', yield* Clock.monotonicTimeNanos)).toBe('not_found');
    yield* TestClock.adjust('1 millis');
    expect(yield* failures.since('eve-1', yield* Clock.monotonicTimeNanos)).toBeUndefined();
  }),
);

it.effect('only recent sessions are kept', () =>
  Effect.gen(function* () {
    const failures = yield* make;
    for (let i = 0; i <= 256; i++) yield* failures.record('eve-' + i, 'auth');
    expect(yield* failures.since('eve-0', 0n)).toBeUndefined();
    expect(yield* failures.since('eve-1', 0n)).toBe('auth');
    expect(yield* failures.since('eve-256', 0n)).toBe('auth');
  }),
);

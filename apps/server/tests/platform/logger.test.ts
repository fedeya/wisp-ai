import { Effect, Fiber } from 'effect';
import { expect, test } from 'vitest';
import { serverLogging } from '#/platform/logger';
import { captureLogs } from '../capture-logs.ts';
import { match } from '../support.ts';

test('server callbacks write JSON with structured fields and no credentials', async () => {
  const logs = captureLogs();
  const runFork = Effect.runSync(
    Effect.context<never>().pipe(Effect.map(Effect.runForkWith), Effect.provide(serverLogging)),
  );
  const logged = runFork(
    Effect.logWarning('Test warning').pipe(
      Effect.annotateLogs({
        event: 'bridge.test',
        authorization: 'secret',
        apiKey: 'secret',
        token: 'secret',
        password: 'secret',
        headers: { authorization: 'secret', accept: 'application/json' },
      }),
    ),
  );
  await Effect.runPromise(Fiber.join(logged));
  expect(logs()).toEqual([
    {
      level: 'WARN',
      timestamp: match.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      component: 'bridge',
      event: 'bridge.test',
      msg: 'Test warning',
      headers: { accept: 'application/json' },
    },
  ]);
});

test('native Effect logs use the same format and preserve their severity', () => {
  const logs = captureLogs();
  Effect.runSync(
    Effect.gen(function* () {
      yield* Effect.logDebug('Filtered');
      yield* Effect.logError('Agent error').pipe(
        Effect.annotateLogs({ event: 'agent.test', token: 'secret' }),
      );
    }).pipe(Effect.provide(serverLogging)),
  );
  expect(logs()).toEqual([
    {
      level: 'ERROR',
      timestamp: match.any(String),
      component: 'bridge',
      event: 'agent.test',
      msg: 'Agent error',
    },
  ]);
});

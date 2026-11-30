import { expect, it } from '@effect/vitest';
import { Effect, SubscriptionRef } from 'effect';
import { TestClock } from 'effect/testing';
import { expireFeedback } from './feedback-expiry';
import type { FeedbackState } from './feedback-expiry';

/** The expiry over a store of its own, which `clear` empties as the desktop store's does. */
const start = Effect.gen(function* () {
  const state = yield* SubscriptionRef.make<FeedbackState>({
    feedback: '',
    failed: false,
    busy: '',
  });
  const clear = SubscriptionRef.update(state, (current) => ({ ...current, feedback: '' }));
  yield* Effect.forkScoped(expireFeedback(SubscriptionRef.changes(state), clear));
  yield* TestClock.adjust(0);
  return {
    change: (patch: Partial<FeedbackState>) =>
      SubscriptionRef.update(state, (current) => ({ ...current, ...patch })).pipe(
        Effect.andThen(TestClock.adjust(0)),
      ),
    feedback: Effect.map(SubscriptionRef.get(state), ({ feedback }) => feedback),
  };
});

it.effect('feedback clears after 5 seconds, and a new message starts the wait over', () =>
  Effect.gen(function* () {
    const store = yield* start;
    yield* store.change({ feedback: 'First.' });
    yield* TestClock.adjust('4 seconds');
    yield* store.change({ feedback: 'Second.' });
    yield* TestClock.adjust(4999);
    expect(yield* store.feedback).toBe('Second.');
    yield* TestClock.adjust(1);
    expect(yield* store.feedback).toBe('');
  }).pipe(Effect.scoped),
);

it.effect('failure feedback stays for 10 seconds, and none expires while a write is busy', () =>
  Effect.gen(function* () {
    const store = yield* start;
    yield* store.change({ feedback: 'Sign-in is not pending.', failed: true });
    yield* store.change({ busy: 'Installing addon' });
    yield* TestClock.adjust('20 seconds');
    expect(yield* store.feedback).toBe('Sign-in is not pending.');
    yield* store.change({ busy: '' });
    yield* TestClock.adjust(9999);
    expect(yield* store.feedback).toBe('Sign-in is not pending.');
    yield* TestClock.adjust(1);
    expect(yield* store.feedback).toBe('');
  }).pipe(Effect.scoped),
);

it.effect('a change to whether the feedback is a failure starts the wait over', () =>
  Effect.gen(function* () {
    const store = yield* start;
    yield* store.change({ feedback: 'Saved.' });
    yield* TestClock.adjust('4 seconds');
    yield* store.change({ failed: true });
    yield* TestClock.adjust('9 seconds');
    expect(yield* store.feedback).toBe('Saved.');
    yield* TestClock.adjust('1 second');
    expect(yield* store.feedback).toBe('');
  }).pipe(Effect.scoped),
);

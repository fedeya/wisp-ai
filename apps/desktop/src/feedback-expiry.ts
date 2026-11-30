// @effect-migrated
import { Effect, FiberHandle, Stream } from 'effect';

/** What the expiry reads of the store: the feedback, whether it is a failure, and the write in progress. */
export type FeedbackState = {
  readonly feedback: string;
  readonly failed: boolean;
  readonly busy: string;
};

/** The feedback on screen while nothing is busy, or null. */
type ShownFeedback = { readonly feedback: string; readonly failed: boolean } | null;
const shownFeedback = ({ feedback, failed, busy }: FeedbackState): ShownFeedback =>
  feedback && !busy ? { feedback, failed } : null;
const sameFeedback = (a: ShownFeedback, b: ShownFeedback) =>
  a === b || (a !== null && b !== null && a.feedback === b.feedback && a.failed === b.failed);

/**
 * Runs `clear` 5 seconds after feedback shows (10 after a failure), once
 * nothing is busy. Another message, or a write starting, starts the wait over.
 * It runs until it is interrupted.
 */
export const expireFeedback = (states: Stream.Stream<FeedbackState>, clear: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const expiry = yield* FiberHandle.make<void, never>();
    yield* states.pipe(
      Stream.map(shownFeedback),
      Stream.changesWith(sameFeedback),
      Stream.runForEach((shown) =>
        shown === null
          ? FiberHandle.clear(expiry)
          : FiberHandle.run(
              expiry,
              Effect.sleep(shown.failed ? '10 seconds' : '5 seconds').pipe(Effect.andThen(clear)),
            ),
      ),
    );
  }).pipe(Effect.scoped);

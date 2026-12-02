import { describe, expect, it } from '@effect/vitest';
import { Effect, Schema, Stream } from 'effect';
import { completedResponse } from '#/platform/response-stream';

class BodyFailed extends Schema.TaggedError<BodyFailed>()('BodyFailed', {}) {}

/** A streamed body of `events`, one `data:` line each. */
const body = (...events: readonly unknown[]) =>
  Stream.make(
    new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')),
  );

describe('completedResponse', () => {
  it.effect('fills an empty output with the items finished in separate events', () =>
    Effect.gen(function* () {
      const completed = yield* completedResponse(
        body(
          { type: 'response.output_item.done', output_index: 1, item: { id: 'second' } },
          { type: 'response.output_item.done', output_index: 0, item: { id: 'first' } },
          { type: 'response.completed', response: { id: 'answer', output: [] } },
        ),
      );
      expect(completed).toEqual({ id: 'answer', output: [{ id: 'first' }, { id: 'second' }] });
    }),
  );

  it.effect('fails on a failed event and on a stream that ends first', () =>
    Effect.gen(function* () {
      const failed = yield* completedResponse(body({ type: 'response.failed' })).pipe(Effect.flip);
      expect(failed).toMatchObject({
        _tag: 'ResponseStreamError',
        message: 'ChatGPT did not complete this response.',
      });
      const partial = yield* completedResponse(
        body({ type: 'response.output_text.delta', delta: 'x' }),
      ).pipe(Effect.flip);
      expect(partial).toMatchObject({ message: 'ChatGPT response was interrupted.' });
    }),
  );

  it.effect("keeps the body's own failure", () =>
    Effect.gen(function* () {
      const failure = yield* completedResponse(Stream.fail(new BodyFailed())).pipe(Effect.flip);
      expect(failure).toBeInstanceOf(BodyFailed);
    }),
  );
});

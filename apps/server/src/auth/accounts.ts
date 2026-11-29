// @effect-migrated
import { Context, Effect, Fiber, FiberSet, Layer, PubSub, Ref, Stream } from 'effect';
import { HostOperationError } from '#/platform/errors';
import { Lifecycle } from '#/platform/lifecycle';
import { SessionState } from '#/session';
import { Settings } from '#/settings';

/**
 * The account changes the Desktop API makes (sign-in, connections and model
 * lists), one at a time, and saving the default model.
 */
export class AccountOperations extends Context.Service<
  AccountOperations,
  {
    /** Whether an account operation is running; turns wait for it. */
    readonly busy: Effect.Effect<boolean>;
    /**
     * Runs one account change at a time. Fails at once while another one or a
     * chat turn is running, or while Wisp is stopping. The change keeps running
     * when the request that started it goes away, and closing waits for it.
     */
    readonly run: <A, E, R>(
      operation: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | HostOperationError, R>;
    /** Each account change that finished, failed or not, while Wisp was not stopping. */
    readonly completed: Stream.Stream<void>;
    /** Saves the default model; fails while Wisp is stopping. */
    readonly saveModel: (model: string) => Effect.Effect<void, HostOperationError>;
  }
>()('@wisp/server/auth/AccountOperations') {}

const refusal = (message: string) => new HostOperationError({ cause: Error(message) });

/** Account operations that refuse to start while a turn runs in `SessionState`. */
export const layer = Layer.effect(
  AccountOperations,
  Effect.gen(function* () {
    const { stopping } = yield* Lifecycle;
    const session = yield* SessionState;
    const settings = yield* Settings;
    const running = yield* Ref.make(false);
    const finished = yield* PubSub.unbounded<void>();
    const operations = yield* FiberSet.make<unknown, unknown>();
    // Closing waits for the running operation to settle.
    yield* Effect.addFinalizer(() => FiberSet.awaitEmpty(operations));

    const activeTurn = Effect.map(session.get, ({ chats }) =>
      chats.some((chat) => chat.status === 'working'),
    );
    const settle = Ref.set(running, false).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          stopping.isOpen() ? Effect.void : Effect.asVoid(PubSub.publish(finished, undefined)),
        ),
      ),
    );

    const run = Effect.fn('AccountOperations.run')(function* <A, E, R>(
      operation: Effect.Effect<A, E, R>,
    ) {
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Claimed last: the claim is the only check that changes anything.
          if (
            stopping.isOpen() ||
            (yield* Ref.get(running)) ||
            (yield* activeTurn) ||
            !(yield* Ref.modify(running, (busy) => [!busy, true]))
          ) {
            return yield* refusal('Wait for the active operation to finish.');
          }
          const fiber = yield* FiberSet.run(operations, Effect.ensuring(operation, settle));
          return yield* restore(Fiber.join(fiber));
        }),
      );
    });

    const saveModel = Effect.fn('AccountOperations.saveModel')(function* (model: string) {
      if (stopping.isOpen()) {
        return yield* refusal('Wisp is stopping.');
      }
      yield* settings.update({ model }).pipe(
        Effect.mapError(
          (error) =>
            new HostOperationError({
              // What Node's file system failed with, as it was.
              cause: error._tag === 'PlatformError' ? (error.cause ?? error) : error,
            }),
        ),
      );
    });

    return AccountOperations.of({
      busy: Ref.get(running),
      run,
      completed: Stream.fromPubSub(finished),
      saveModel,
    });
  }),
);

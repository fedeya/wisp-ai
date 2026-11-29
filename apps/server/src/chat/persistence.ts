// @effect-migrated
import { Effect, Layer, Stream } from 'effect';
import { Lifecycle } from '#/platform/lifecycle';
import { SessionState } from '#/session';
import { ChatRepository } from './repo.ts';

/**
 * The chats in \`SessionState\` and their saved copy: loaded when the layer is
 * built, saved (debounced) after each burst of session changes while Wisp is
 * not stopping, and saved once more when it closes, after everything that
 * changes them has stopped; a failure there is a cleanup failure.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const repository = yield* ChatRepository;
    const session = yield* SessionState;
    const { stopping } = yield* Lifecycle;
    const loaded = yield* repository.load;
    yield* session.update((state) => ({ ...state, chats: loaded }));
    yield* Effect.addFinalizer(() =>
      session.get.pipe(
        Effect.flatMap(({ chats }) => repository.save(chats)),
        Effect.orDie,
      ),
    );
    // Each burst schedules the save of the chats as they are when it runs.
    yield* session.changes.pipe(
      Stream.runForEachArray(() =>
        stopping.isOpen()
          ? Effect.void
          : repository.schedule(Effect.map(session.get, ({ chats }) => chats)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }),
);

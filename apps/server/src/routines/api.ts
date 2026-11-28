// @effect-migrated
import { Clock, Effect, Option } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi, DesktopRequestError } from '@wisp/protocol/desktop-api';
import { SessionState } from '#/session';
import { isWorking, openChat } from '../chat/chat-lifecycle.ts';
import { refused } from '../errors.ts';
import { SnapshotPublisher } from '../game/snapshot-publisher.ts';
import { RoutineRepository } from './repo.ts';

/** The Desktop API's routines: pause, resume or remove one, and open a run's conversation. */
export const desktopHandlers = HttpApiBuilder.group(
  DesktopApi,
  'routines',
  Effect.fnUntraced(function* (handlers) {
    const routines = yield* RoutineRepository;
    const session = yield* SessionState;
    const snapshot = yield* SnapshotPublisher;
    return handlers.handleAll({
      action: ({ payload: { characterKey, operation, id } }) =>
        routines
          .mutate(characterKey, { operation, id })
          .pipe(
            Effect.andThen(snapshot.invalidate),
            Effect.as({ ok: true } as const),
            Effect.mapError(refused),
          ),
      open: ({ payload }) =>
        Effect.gen(function* () {
          const state = yield* session.get;
          const key = state.currentCharacterKey;
          const run = key
            ? Option.getOrUndefined(yield* routines.getRun(payload.id, key))
            : undefined;
          const chat = run && state.chats.find((chat) => chat.id === run.id);
          if (!run || !chat) {
            return yield* new DesktopRequestError({
              message: 'Log into the character first; the conversation must still exist',
            });
          }
          if (isWorking(chat)) {
            return yield* new DesktopRequestError({ message: 'Wait for the routine to finish' });
          }
          yield* Effect.sync(() => openChat(chat));
          const routineCommand = { seq: yield* Clock.currentTimeMillis, id: run.id };
          // Also tells the subscribers that the chat was opened in place.
          yield* session.update((current) => ({ ...current, activeChat: run.id, routineCommand }));
          return { ok: true } as const;
        }).pipe(Effect.mapError(refused)),
    });
  }),
);

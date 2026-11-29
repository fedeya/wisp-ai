import { Effect } from 'effect';
import { initialSession, make, SessionState, type Session } from '#/session';

/**
 * A real `SessionState` that starts as `initial`. `onCommit` runs on each
 * `commit` and `updateChat`, before it tells the subscribers, so tests can
 * count the changes of chats they hear about.
 */
export function sessionState(
  initial: Session = initialSession(),
  onCommit?: () => void,
): SessionState['Service'] {
  const service = Effect.runSync(make(initial));
  return onCommit
    ? SessionState.of({
        ...service,
        commit: Effect.sync(onCommit).pipe(Effect.andThen(service.commit)),
        updateChat: (id, f) =>
          Effect.sync(onCommit).pipe(Effect.andThen(service.updateChat(id, f))),
      })
    : service;
}

/** The session `service` holds now. */
export const current = (service: SessionState['Service']) => Effect.runSync(service.get);

/** The chat `id` as `service` holds it now. */
export const currentChat = (service: SessionState['Service'], id: string) =>
  current(service).chats.find((chat) => chat.id === id);

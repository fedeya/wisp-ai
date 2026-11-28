// @effect-migrated
import { Clock, Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi, DesktopRequestError } from '@wisp/protocol/desktop-api';
import { SessionState } from '#/session';
import { refused } from '../errors.ts';
import { SnapshotPublisher } from '../game/snapshot-publisher.ts';
import { PanelRepository } from './repo.ts';

/** The Desktop API's panel actions: remove a saved panel, or show or hide it in game. */
export const desktopHandlers = HttpApiBuilder.group(
  DesktopApi,
  'panels',
  Effect.fnUntraced(function* (handlers) {
    const panels = yield* PanelRepository;
    const session = yield* SessionState;
    const snapshot = yield* SnapshotPublisher;
    return handlers.handleAll({
      action: ({ payload: { characterKey, id, action } }) =>
        Effect.gen(function* () {
          if (!(yield* panels.list(characterKey)).some((panel) => panel.id === id)) {
            return yield* new DesktopRequestError({ message: 'Panel not found' });
          }
          if (action === 'remove') {
            yield* panels.mutate(characterKey, { operation: 'remove', id });
            yield* snapshot.invalidate;
          } else {
            if (characterKey !== (yield* session.get).currentCharacterKey) {
              return yield* new DesktopRequestError({ message: 'Log into this character first' });
            }
            const panelCommand = { seq: yield* Clock.currentTimeMillis, id, characterKey, action };
            yield* session.update((state) => ({ ...state, panelCommand }));
          }
          return { ok: true } as const;
        }).pipe(Effect.mapError(refused)),
    });
  }),
);

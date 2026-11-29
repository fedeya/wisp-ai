// @effect-migrated
import { Effect } from 'effect';
import { SessionState } from '#/session';
import { CharacterKeys } from './character-keys.ts';
import { errorMessage } from '#/platform/errors';
import type { PanelRepository } from '../panels/repo.ts';
import type { CharacterProfile } from './context.ts';

interface CharacterAdoptionDependencies {
  panels: Pick<PanelRepository['Service'], 'refresh'>;
}

/**
 * The first time a character shows up with a GUID key in this server, save
 * its name for labels and move what was saved under its pre-GUID keys to it,
 * the chats in `SessionState` included. GUID keys never change, so this
 * happens once per character.
 *
 * Packet handling waits for the move, so subsequent packets see the GUID key.
 */
export const createCharacterAdoption = Effect.fnUntraced(function* (
  deps: CharacterAdoptionDependencies,
) {
  const session = yield* SessionState;
  const keys = yield* CharacterKeys;
  const seen = new Map<string, string>();
  const adopt = Effect.fn('CharacterAdoption.adopt')(function* (character: CharacterProfile) {
    if (!character.guid) return;
    const label = JSON.stringify([character.name, character.realm]);
    if (seen.get(character.key) === label) return;
    const merged = yield* keys.adopt(
      character,
      session.get.pipe(Effect.map(({ chats }) => chats.map((chat) => chat.characterKey))),
    );
    seen.set(character.key, label);
    // Staged, so the chats moved and the panels refreshed reach the subscribers together.
    yield* session.stage((state) => ({
      ...state,
      chats: state.chats.map((chat) =>
        chat.characterKey && merged.includes(chat.characterKey)
          ? { ...chat, characterKey: character.key }
          : chat,
      ),
    }));
    if (merged.length) {
      yield* deps.panels.refresh;
      yield* Effect.logInfo('Saved character data moved to its GUID key').pipe(
        Effect.annotateLogs({ event: 'character.keys_merged', count: merged.length }),
      );
    }
    yield* session.commit;
  }, Effect.uninterruptible);
  const logFailure = (error: unknown) =>
    Effect.logWarning('Could not move saved character data').pipe(
      Effect.annotateLogs({ event: 'character.keys_merge_failed', error: errorMessage(error) }),
    );
  return (character: CharacterProfile) =>
    adopt(character).pipe(Effect.catch(logFailure), Effect.catchDefect(logFailure));
});

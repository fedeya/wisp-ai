// @effect-migrated
import { Effect } from 'effect';
import type { MemoryView } from '#/session';
import { MemoryRepository } from './repo.ts';

/** The addon's memory page: the player's preferences, then the character's memory. */
export const memoryView = Effect.fn('Memory.snapshot')(function* (identity: string | undefined) {
  const repository = yield* MemoryRepository;
  const preferences = yield* repository.read({ slot: 'preferences', owner: 'local-player' });
  const character = identity ? yield* repository.read({ slot: 'character', owner: identity }) : [];
  const view: MemoryView = {
    status: 'available',
    entries: [
      ...preferences.map((entry) => ({ ...entry, slot: 'preferences' })),
      ...character.map((entry) => ({ ...entry, slot: 'character' })),
    ],
  };
  return view;
});

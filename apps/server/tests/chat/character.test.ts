import { describe, expect, it } from '@effect/vitest';
import { characterIdentity, characterProfile } from '#/chat';

const reading = (data: unknown, status = 'available') => ({
  sections: { character: { status, data } },
});

describe('characterProfile', () => {
  it('keys a character by its GUID, or by realm and name without one', () => {
    expect(characterProfile(reading({ name: 'Ana', realm: '', guid: 'Player-1' }))).toEqual({
      key: '["WoW Forever","Player-1"]',
      game: 'WoW Forever',
      realm: '',
      name: 'Ana',
      guid: 'Player-1',
    });
    expect(
      characterProfile(reading({ name: 'Ana', realm: 'R', game: 'Classic', guid: '' })),
    ).toEqual({ key: '["Classic","R","Ana"]', game: 'Classic', realm: 'R', name: 'Ana' });
    expect(characterProfile(reading({ name: 'Ana', realm: 'R', game: 7, guid: 8 }))).toEqual({
      key: '["WoW Forever","R","Ana"]',
      game: 'WoW Forever',
      realm: 'R',
      name: 'Ana',
    });
  });

  it('has no profile without an available reading that names the character', () => {
    for (const value of [
      undefined,
      'Ana',
      { sections: [] },
      reading({ name: 'Ana', realm: 'R' }, 'unavailable'),
      reading({ name: '', realm: 'R' }),
      reading({ name: 'Ana' }),
      reading({ name: 'Ana', realm: 1 }),
      reading(['Ana', 'R']),
      reading('Ana'),
    ]) {
      expect(characterProfile(value)).toBeUndefined();
      expect(characterIdentity(value)).toBeUndefined();
    }
  });
});

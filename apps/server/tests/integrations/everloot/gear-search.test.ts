import { expect, it } from '@effect/vitest';
import { Effect, Exit, Schema } from 'effect';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { armorSearchInput, weaponSearchInput } from '@wisp/agent/contract/game-inspection';
import type { Everloot } from '@wisp/agent/mcp';
import {
  gearCategory,
  searchGear,
  type GearSearch,
} from '../../../src/integrations/everloot/gear-search.ts';

const armor = (args: unknown): GearSearch => ({
  kind: 'search_armor',
  args: Schema.decodeUnknownSync(armorSearchInput)(args, rejectUnknownKeys),
});
const weapons = (args: unknown): GearSearch => ({
  kind: 'search_weapons',
  args: Schema.decodeUnknownSync(weaponSearchInput)(args, rejectUnknownKeys),
});

function catalog(pages: Record<string, { ids: number[]; total?: number }>) {
  const calls: Array<Record<string, unknown>> = [];
  const readEverloot: Everloot.Lookup<never> = (tool, args) =>
    Effect.sync(() => {
      expect(tool).toBe('item_categories');
      calls.push(args);
      const page = pages[String(args.quality)] ?? { ids: [] };
      return {
        label: 'found in game files, unconfirmed',
        build: '1.60.1.70959',
        items: page.ids.map((itemId) => ({ itemId })),
        total: page.total ?? page.ids.length,
      };
    });
  return { readEverloot, calls };
}

const noGameRead = () => Effect.die(new Error('Unexpected game read'));

it('gear searches map onto the game-file categories', () => {
  expect(gearCategory(armor({ slot: 'feet', armorType: 'cloth' }))).toEqual({
    class: 'armor',
    subclass: 'cloth',
    slot: 'feet',
  });
  expect(gearCategory(armor({ slot: 'finger', armorType: 'plate' }))).toEqual({
    class: 'armor',
    subclass: 'miscellaneous',
    slot: 'finger',
  });
  expect(gearCategory(armor({ slot: 'back' }))).toEqual({
    class: 'armor',
    subclass: 'cloth',
    slot: 'back',
  });
  expect(gearCategory(weapons({ weaponType: 'wands' }))).toEqual({
    class: 'weapons',
    subclass: 'wands',
  });
  expect(gearCategory(weapons({ weaponType: 'shields' })).subclass).toBe('shields');
  expect(gearCategory(weapons({ weaponType: 'held-in-off-hand' })).slot).toBe('held-in-off-hand');
  const chest = Schema.decodeUnknownExit(armorSearchInput)({ slot: 'chest' }, rejectUnknownKeys);
  expect(Exit.isFailure(chest)).toBe(true);
});

it.effect(
  'a search lists every requested quality and reads the merged IDs from the game once',
  () =>
    Effect.gen(function* () {
      const { readEverloot, calls } = catalog({
        common: { ids: [1, 2] },
        uncommon: { ids: [2, 3], total: 120 },
        rare: { ids: [4] },
      });
      const reads: unknown[] = [];
      const result = yield* searchGear(
        armor({ slot: 'feet', armorType: 'cloth', maxRequiredLevel: 21 }),
        (inspection) =>
          Effect.sync(() => {
            reads.push(inspection);
            return { status: 'available', data: { items: [{ id: 3 }] } };
          }),
        readEverloot,
      );
      expect(calls.map((call) => call.quality)).toEqual(['common', 'uncommon', 'rare']);
      expect(calls[0]).toMatchObject({
        class: 'armor',
        subclass: 'cloth',
        slot: 'feet',
        limit: 100,
      });
      expect(reads).toEqual([
        {
          kind: 'gear_candidates',
          args: { itemIds: [1, 2, 3, 4], minRequiredLevel: undefined, maxRequiredLevel: 21 },
        },
      ]);
      expect(result).toMatchObject({
        status: 'available',
        data: { items: [{ id: 3 }] },
        catalog: {
          listed: 4,
          build: '1.60.1.70959',
          incomplete: true,
          byQuality: { uncommon: { total: 120, listed: 2 } },
        },
      });
    }),
);

it.effect('empty listings skip the game read', () =>
  Effect.gen(function* () {
    const { readEverloot } = catalog({});
    const result = yield* searchGear(
      weapons({ weaponType: 'wands', quality: ['epic'] }),
      noGameRead,
      readEverloot,
    );
    expect(result).toMatchObject({
      data: { items: [] },
      catalog: { listed: 0, incomplete: false },
    });
  }),
);

it.effect('catalog failures surface as tool errors', () =>
  Effect.gen(function* () {
    const failure = yield* Effect.flip(
      searchGear(weapons({ weaponType: 'staves' }), noGameRead, () =>
        Effect.fail(new Error('Everloot unavailable')),
      ),
    );
    expect(failure.message).toBe('Everloot item catalog could not list this category');
    expect(failure).toMatchObject({ cause: new Error('Everloot unavailable') });
  }),
);

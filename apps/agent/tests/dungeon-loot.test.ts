import { describe, expect, it } from '@effect/vitest';
import { vi } from 'vitest';
import { Effect, Schema } from 'effect';
import { dungeonLootInput } from '../src/contract/game-inspection.ts';
import { Service as Game, unavailableGameAccess } from '../src/contract/game.ts';
import { bundledLoot, dungeonLoot, LootData } from '../src/wisp/dungeon-loot.ts';
import generated from '../src/wisp/dungeon-loot.json' with { type: 'json' };
import tool from '../src/wisp/tools/wow__dungeon_loot.ts';
import type { InspectionResult } from '../src/contract/game-inspection-results.ts';
import { arrayContaining, defined, first, objectContaining, runTool } from './support.ts';

type GearReading = InspectionResult<'gear_candidates'>;

it.effect('runs the loot tool against the catalog, asking GameAccess only for raw items', () =>
  Effect.gen(function* () {
    const readGearCandidates = vi.fn<typeof unavailableGameAccess.readGearCandidates>((_, args) =>
      Effect.succeed({
        status: 'available',
        data: { items: args.itemIds.map((id) => ({ id, name: `Item ${id}` })) },
      }),
    );
    const result = yield* runTool(
      tool,
      { instanceMapId: 389 },
      { session: { id: 'turn' }, callId: 'loot' },
    ).pipe(Effect.provideService(Game, { ...unavailableGameAccess, readGearCandidates }));
    expect(readGearCandidates).toHaveBeenCalledExactlyOnceWith('turn', {
      itemIds: arrayContaining([14149]),
      minRequiredLevel: 0,
      maxRequiredLevel: 100,
      includeOther: true,
    });
    expect(result).toMatchObject({
      status: 'available',
      instances: [
        {
          name: 'Ragefire Chasm',
          bosses: arrayContaining([
            objectContaining({
              name: 'Taragaman the Hungerer',
              items: arrayContaining([objectContaining({ id: 14149, name: 'Item 14149' })]),
            }),
          ]),
        },
      ],
    });
  }),
);

const data = {
  generated: { note: 'test data' },
  data: {
    instances: [
      {
        key: 'Ragefire',
        name: 'Ragefire Chasm',
        instanceMapId: 389,
        kind: 'dungeon',
        levels: { min: 10, recommended: 13, max: 18 },
        bosses: [
          {
            name: 'Jergosh the Invoker',
            npcIds: [11518],
            items: [
              { id: 14150, chance: 36.36 },
              { id: 253906, forever: true },
            ],
          },
          { name: 'Bazzalan', npcIds: [11519], items: [{ id: 273003, forever: true }] },
        ],
      },
      {
        key: 'TheAlcazPrison',
        name: 'Alcaz Prison',
        instanceMapId: 2994,
        kind: 'dungeon',
        forever: true,
        bosses: [{ name: 'Zarla Ober', noDropsYet: true, items: [] }],
      },
    ],
  },
};

describe('dungeon loot', () => {
  it.effect('joins each boss drop with the game reading and keeps unread items', () =>
    Effect.gen(function* () {
      const reads: unknown[] = [];
      const result = yield* dungeonLoot(
        { instanceMapId: 389, boss: 'jergosh' },
        (args) => {
          reads.push(args);
          return Effect.succeed({
            status: 'available',
            data: {
              status: 'loading',
              items: [{ id: 14150, name: 'Robe of Evocation', itemLevelGain: 4 }],
              other: [],
              loadingIds: [253906],
            },
          });
        },
        data,
      );
      expect(reads).toEqual([
        {
          itemIds: [14150, 253906],
          minRequiredLevel: 0,
          maxRequiredLevel: 100,
          includeOther: true,
        },
      ]);
      expect(result.status).toBe('loading');
      expect(result.loadingIds).toEqual([253906]);
      const instance = first(result.instances);
      expect(instance.bosses.map((boss) => boss.name)).toEqual(['Jergosh the Invoker']);
      expect(first(instance.bosses).items).toEqual([
        { id: 14150, name: 'Robe of Evocation', itemLevelGain: 4, chance: 36.36 },
        { id: 253906, addedInForever: true, unread: true },
      ]);
    }),
  );

  it.effect('keeps shared loot when filtering by boss and labels only trash as trash', () =>
    Effect.gen(function* () {
      const zulGurub = {
        key: "Zul'Gurub",
        name: "Zul'Gurub",
        instanceMapId: 309,
        kind: 'raid',
        bosses: [
          { name: 'High Priestess Jeklik', npcIds: [14517], items: [{ id: 19721 }] },
          { name: 'High Priest Venoxis', npcIds: [14507], items: [{ id: 19900 }] },
          { name: 'High Priest Shared loot', extra: true, items: [{ id: 22721 }] },
          { name: 'Trash', extra: true, items: [{ id: 19727 }] },
          { name: 'Jinxed Hoodoo Pile', extra: true, items: [{ id: 19881 }] },
        ],
      };
      const loot = { ...data, data: { instances: [zulGurub] } };
      const unread = () =>
        Effect.succeed<GearReading>({
          status: 'available',
          data: { items: [] },
        });
      const jeklik = yield* dungeonLoot({ instanceMapId: 309, boss: 'jeklik' }, unread, loot);
      expect(first(jeklik.instances).bosses.map((entry) => [entry.name, entry.source])).toEqual([
        ['High Priestess Jeklik', 'boss'],
        ['High Priest Shared loot', 'shared'],
      ]);
      const all = yield* dungeonLoot({ instanceMapId: 309 }, unread, loot);
      expect(first(all.instances).bosses.map((entry) => entry.source)).toEqual([
        'boss',
        'boss',
        'shared',
        'trash',
        'other',
      ]);
    }),
  );

  it.effect('hides gear the class can never use and summarizes upgrades without a boss', () =>
    Effect.gen(function* () {
      const reading = {
        status: 'available',
        data: {
          status: 'available',
          items: [
            {
              id: 1,
              name: 'Bow',
              slot: 18,
              itemLevelGain: 12,
              proficiency: 'trainable',
              trainableAtLevel: 1,
            },
            {
              id: 2,
              name: 'Plate Helm',
              slot: 1,
              itemLevelGain: 20,
              proficiency: 'class_cannot_use',
            },
            {
              id: 3,
              name: 'Cloth Gloves',
              slot: 10,
              itemLevelGain: 4,
              statDelta: { ITEM_MOD_INTELLECT_SHORT: 2 },
              proficiency: 'usable',
            },
            { id: 4, name: 'Old Boots', slot: 8, itemLevelGain: -3, proficiency: 'usable' },
          ],
          other: [{ id: 5, name: 'Recipe' }],
        },
      } satisfies GearReading;
      const loot = {
        ...data,
        data: {
          instances: [
            {
              key: 'Test',
              name: 'Test Keep',
              instanceMapId: 1,
              kind: 'dungeon',
              bosses: [{ name: 'Boss', items: [1, 2, 3, 4, 5].map((id) => ({ id, chance: id })) }],
            },
          ],
        },
      };
      const summary = yield* dungeonLoot({ instanceMapId: 1 }, () => Effect.succeed(reading), loot);
      expect(summary.detail).toBe('summary');
      // Every usable drop in a few fields; the plate helm is only counted.
      expect(first(summary.instances).bosses[0]).toEqual({
        name: 'Boss',
        source: 'boss',
        hiddenUnusable: 1,
        upgradeCount: 2,
        items: [
          {
            id: 1,
            name: 'Bow',
            chance: 1,
            itemLevelGain: 12,
            proficiency: 'trainable',
            trainableAtLevel: 1,
          },
          {
            id: 3,
            name: 'Cloth Gloves',
            chance: 3,
            itemLevelGain: 4,
            statDelta: { ITEM_MOD_INTELLECT_SHORT: 2 },
          },
          { id: 4, name: 'Old Boots', chance: 4 },
          { id: 5, name: 'Recipe', chance: 5 },
        ],
      });

      const full = yield* dungeonLoot(
        { instanceMapId: 1, detail: 'full', includeUnusable: true },
        () => Effect.succeed(reading),
        loot,
      );
      expect(defined(first(first(full.instances).bosses).items).map((item) => item.id)).toEqual([
        1, 2, 3, 4, 5,
      ]);
      expect(first(first(full.instances).bosses).hiddenUnusable).toBeUndefined();
    }),
  );

  it.effect('falls back to the summary when full detail is too large', () =>
    Effect.gen(function* () {
      const ids = Array.from({ length: 300 }, (_, index) => index + 1);
      const loot = {
        ...data,
        data: {
          instances: [
            {
              key: 'Big',
              name: 'Big Raid',
              instanceMapId: 2,
              kind: 'raid',
              bosses: [{ name: 'Boss', items: ids.map((id) => ({ id })) }],
            },
          ],
        },
      };
      const result = yield* dungeonLoot(
        { instanceMapId: 2, detail: 'full' },
        () =>
          Effect.succeed({
            status: 'available',
            data: {
              items: ids.map((id) => ({
                id,
                name: `Item ${id}`,
                stats: { ITEM_MOD_STAMINA_SHORT: id },
                tooltip: 'x'.repeat(100),
              })),
            },
          }),
        loot,
      );
      expect(result.detail).toBe('summary');
      expect(result.truncated).toContain('boss');
      expect(first(first(result.instances).bosses).items).toHaveLength(300);
      expect(defined(first(first(result.instances).bosses).items)[0]).toEqual({
        id: 1,
        name: 'Item 1',
      });
    }),
  );

  it.effect('reads the populated table when a name matches only an empty one of the same map', () =>
    Effect.gen(function* () {
      const loot = {
        ...data,
        data: {
          instances: [
            {
              key: 'Onyxia',
              name: 'Onyxia',
              instanceMapId: 249,
              kind: 'raid',
              bosses: [{ name: 'Onyxia', items: [{ id: 17078 }] }],
            },
            {
              key: 'OnyxiasLairNew',
              name: 'Onyxias Lair',
              instanceMapId: 249,
              kind: 'raid',
              bosses: [],
            },
          ],
        },
      };
      const result = yield* dungeonLoot(
        { dungeon: "Onyxia's Lair", boss: 'onyxia' },
        () => Effect.succeed({ status: 'available', data: { items: [] } }),
        loot,
      );
      expect(defined(result.instances).map((instance) => instance.name)).toEqual([
        'Onyxia',
        'Onyxias Lair',
      ]);
      expect(defined(first(first(result.instances).bosses).items).map((item) => item.id)).toEqual([
        17078,
      ]);
    }),
  );

  it.effect('matches English names without accents and reports bosses without known drops', () =>
    Effect.gen(function* () {
      let read = false;
      const result = yield* dungeonLoot(
        { dungeon: 'alcaz' },
        () => {
          read = true;
          return Effect.die(new Error('Unexpected game read'));
        },
        data,
      );
      expect(read).toBe(false);
      const temple = yield* dungeonLoot(
        { dungeon: "Temple of Atal'Hakkar" },
        () => Effect.succeed({ status: 'available', data: { items: [] } }),
        {
          ...data,
          data: {
            instances: [
              { key: "TheTempleOfAtal'Hakkar", name: 'Sunken Temple', kind: 'dungeon', bosses: [] },
            ],
          },
        },
      );
      expect(temple.instances?.map((instance) => instance.name)).toEqual(['Sunken Temple']);
      expect(first(result.instances).bosses[0]).toMatchObject({
        name: 'Zarla Ober',
        noDropsYet: true,
      });
      expect(
        (yield* dungeonLoot(
          { dungeon: 'nowhere' },
          () => Effect.die(new Error('Unexpected game read')),
          data,
        )).status,
      ).toBe('unavailable');
      expect(
        yield* dungeonLoot(
          { instanceMapId: 389 },
          () => Effect.succeed({ status: 'unavailable', error: 'Item API is unavailable' }),
          data,
        ),
      ).toMatchObject({ status: 'unavailable', error: 'Item API is unavailable' });
      expect(Schema.is(dungeonLootInput)({ boss: 'Jergosh' })).toBe(false);
    }),
  );

  it('ships generated loot for classic and Forever instances', () => {
    const { instances } = Schema.decodeUnknownSync(
      Schema.Struct({
        instances: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            instanceMapId: Schema.optionalKey(Schema.Number),
            bosses: Schema.Array(Schema.Unknown),
          }),
        ),
      }),
    )(generated.data);
    const byMap = new Map(instances.map((instance) => [instance.instanceMapId, instance]));
    expect(byMap.get(389)?.name).toBe('Ragefire Chasm');
    expect(byMap.get(2994)?.name).toBe('Alcaz Prison');
    expect(byMap.get(409)?.name).toBe('Molten Core');
    expect(instances.reduce((sum, instance) => sum + instance.bosses.length, 0)).toBeGreaterThan(
      300,
    );
  });
});

describe('the bundled loot catalog', () => {
  it.effect('decodes from its JSON import; a catalog of another shape does not', () =>
    Effect.gen(function* () {
      const catalog = yield* bundledLoot;
      expect(catalog.data.instances.length).toBeGreaterThan(0);
      const failure = yield* Effect.flip(
        Schema.decodeUnknownEffect(LootData)({
          generated: { note: 'test' },
          data: { instances: [{ key: 'RFC', name: 1, kind: 'dungeon', bosses: [] }] },
        }),
      );
      expect(failure._tag).toBe('SchemaError');
    }),
  );
});

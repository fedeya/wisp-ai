import { assert, describe, it } from '@effect/vitest';
import { Effect, Result } from 'effect';
import { first } from '../../support.ts';
import {
  EquipmentError,
  replaceEquipment,
  type CatalogItem,
  type EquippedItem,
} from '../../../src/integrations/simulation/equipment.ts';

const catalog = new Map<number, CatalogItem>([[500, { id: 500, name: 'Sword' }]]);
const equipped: EquippedItem[] = [
  { slot: 1, id: 10, link: 'item:10:enchant' },
  { slot: 2, id: 11, link: 'item:11' },
];
const replace = (
  gear: readonly EquippedItem[],
  replacements: readonly { slot: number; itemId: number }[],
) => replaceEquipment(gear, replacements, catalog, 'MAGE', 60, 'RaceHuman');
const messageOf = (result: Result.Result<unknown, EquipmentError>) =>
  Result.isFailure(result) ? result.failure.message : undefined;

describe('replaceEquipment', () => {
  it('replaces and clears slots with base catalog items', () => {
    const result = replace(equipped, [
      { slot: 1, itemId: 500 },
      { slot: 2, itemId: 0 },
    ]);
    assert.deepStrictEqual(result, Result.succeed([{ slot: 1, id: 500, link: 'item:500' }]));
  });

  it('leaves the gear reading untouched and ignores item policies the engine owns', () => {
    const policyCatalog = new Map<number, CatalogItem>([
      [1, { id: 1, name: 'Dagger', type: 13, weaponType: 2, handType: 2 }],
      [2, { id: 2, name: 'Staff', type: 13, weaponType: 8, handType: 4 }],
      [3, { id: 3, name: 'Off-hand', type: 13, weaponType: 5, handType: 3 }],
      [4, { id: 4, name: 'High-level ring', type: 11, reqLvl: 60 }],
      [5, { id: 5, name: 'Unique ring', type: 11, unique: true }],
      [6, { id: 6, name: 'Warrior ring', type: 11, classAllowlist: [1] }],
    ]);
    const current = [
      { slot: 16, id: 1, link: 'item:1:123:0:0:0:0:99' },
      { slot: 17, id: 3, link: 'item:3' },
    ];
    const original = structuredClone(current);
    const apply = (replacements: readonly { slot: number; itemId: number }[]) =>
      replaceEquipment(current, replacements, policyCatalog, 'MAGE', 11, 'Human');
    assert.deepStrictEqual(
      apply([
        { slot: 16, itemId: 2 },
        { slot: 17, itemId: 0 },
      ]),
      Result.succeed([{ slot: 16, id: 2, link: 'item:2' }]),
    );
    for (const replacements of [
      [{ slot: 11, itemId: 4 }],
      [
        { slot: 11, itemId: 5 },
        { slot: 12, itemId: 5 },
      ],
      [{ slot: 11, itemId: 6 }],
    ]) {
      assert.isTrue(Result.isSuccess(apply(replacements)));
    }
    assert.deepStrictEqual(current, original);
  });

  it('fails on duplicate slots in the gear reading', () => {
    const item = first(equipped);
    const result = replace([item, item], []);
    assert.strictEqual(messageOf(result), 'The gear reading contains duplicate slots.');
  });

  it('fails on an invalid or repeated replacement slot', () => {
    const message = 'Invalid or duplicate replacement slot.';
    assert.strictEqual(messageOf(replace(equipped, [{ slot: 99, itemId: 500 }])), message);
    assert.strictEqual(
      messageOf(
        replace(equipped, [
          { slot: 1, itemId: 500 },
          { slot: 1, itemId: 500 },
        ]),
      ),
      message,
    );
  });

  it('fails on a candidate absent from the catalog', () => {
    const result = replace(equipped, [{ slot: 1, itemId: 999 }]);
    assert.strictEqual(
      messageOf(result),
      'Candidate item 999 is absent from the pinned simulator database.',
    );
  });

  it.effect('lifts into the Effect error channel as an EquipmentError', () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        Effect.fromResult(replace(equipped, [{ slot: 99, itemId: 1 }])),
      );
      assert.instanceOf(error, EquipmentError);
      assert.strictEqual(error.message, 'Invalid or duplicate replacement slot.');
    }),
  );
});

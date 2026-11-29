import * as NodeServices from '@effect/platform-node/NodeServices';
import { layer } from '@effect/vitest';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Effect, Ref, Schema, Stream } from 'effect';
import { panelContent } from '@wisp/agent/contract/panels';
import { PanelRepository } from '#/panels';
import { seedPanels, temporaryDatabase, withStorage } from './storage-fixture.ts';

const decodePanel = Schema.decodeUnknownSync(panelContent);
const example = {
  id: 'materials',
  title: 'Materials',
  ui: [
    { id: 'root', kind: 'card', title: 'Materials' },
    { id: 'count', parent: 'root', kind: 'stat', label: 'Cloth', value: 'Loading' },
  ],
  bindings: [{ nodeId: 'count', source: 'item_count', itemId: 2589, target: 10 }],
  references: {},
};
layer(NodeServices.layer)('PanelRepository', (it) => {
  it.effect('reads what another writer saved, with no copy to refresh', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const store = yield* PanelRepository;
          assert.deepEqual(yield* store.all, []);
          // Another writer (character adoption, the desktop import) changes the rows.
          yield* seedPanels([
            { ...decodePanel(example), characterKey: 'mage', updatedAt: 1 },
            { ...decodePanel({ ...example, id: 'other' }), characterKey: 'warrior', updatedAt: 2 },
          ]);
          assert.deepEqual(
            (yield* store.all).map((panel) => [panel.characterKey, panel.id]),
            [
              ['mage', 'materials'],
              ['warrior', 'other'],
            ],
          );
          assert.deepEqual(
            (yield* store.list('warrior')).map((panel) => panel.id),
            ['other'],
          );
        }),
      );
    }),
  );

  it.effect(
    'persistent panels isolate characters, survive restart and update by ID without duplication',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        yield* withStorage(
          file,
          Effect.gen(function* () {
            const store = yield* PanelRepository;
            yield* store.mutate('mage', { operation: 'save', panel: decodePanel(example) });
            yield* store.mutate('warrior', {
              operation: 'save',
              panel: decodePanel({ ...example, title: 'Other character' }),
            });
            yield* store.mutate('mage', {
              operation: 'save',
              panel: decodePanel({ ...example, title: 'Updated materials' }),
            });
          }),
        );
        yield* withStorage(
          file,
          Effect.gen(function* () {
            const next = yield* PanelRepository;
            const mage = yield* next.list('mage');
            assert.equal(mage.length, 1);
            assert.equal(mage[0]?.title, 'Updated materials');
            assert.equal((yield* next.list('warrior'))[0]?.title, 'Other character');
            yield* next.mutate('mage', { operation: 'remove', id: 'materials' });
            assert.equal((yield* next.list('warrior')).length, 1);
          }),
        );
        const reopened = yield* withStorage(
          file,
          Effect.flatMap(PanelRepository, (p) => p.all),
        );
        assert.equal(reopened.length, 1);
      }),
  );

  // Each one used to be followed by the snapshot publisher's invalidate.
  it.effect('announces each panel saved or removed, and not reads or refused saves', () =>
    Effect.gen(function* () {
      const file = yield* temporaryDatabase;
      yield* withStorage(
        file,
        Effect.gen(function* () {
          const store = yield* PanelRepository;
          const heard = yield* Ref.make(0);
          yield* store.changes.pipe(
            Stream.runForEach(() => Ref.update(heard, (count) => count + 1)),
            Effect.forkScoped({ startImmediately: true }),
          );
          const count = Effect.yieldNow.pipe(
            Effect.repeat({ times: 3 }),
            Effect.andThen(Ref.get(heard)),
          );
          yield* store.mutate('mage', { operation: 'save', panel: decodePanel(example) });
          assert.equal(yield* count, 1);
          yield* store.mutate('mage', { operation: 'list' });
          yield* store.mutate('mage', { operation: 'get', id: 'materials' });
          assert.equal(yield* count, 1);
          for (let i = 0; i < 11; i++) {
            yield* store.mutate('warrior', {
              operation: 'save',
              panel: decodePanel({ ...example, id: 'panel-' + i }),
            });
          }
          assert.equal(yield* count, 12);
          yield* store.mutate('warrior', { operation: 'save', panel: decodePanel(example) });
          const refused = yield* Effect.flip(
            store.mutate('warrior', {
              operation: 'save',
              panel: decodePanel({ ...example, id: 'one-too-many' }),
            }),
          );
          assert.equal(refused._tag, 'PanelRejected');
          assert.equal(yield* count, 13);
          yield* store.mutate('mage', { operation: 'remove', id: 'materials' });
          assert.equal(yield* count, 14);
        }).pipe(Effect.scoped),
      );
    }),
  );
});
test('panel schema validates parents, bindings, IDs and excludes stale settings actions', () => {
  assert.throws(() =>
    decodePanel({
      ...example,
      bindings: [{ nodeId: 'missing', source: 'item_count', itemId: 1 }],
    }),
  );
  assert.throws(() =>
    decodePanel({ ...example, bindings: [{ nodeId: 'count', source: 'item_count' }] }),
  );
  assert.throws(() =>
    decodePanel({
      ...example,
      ui: [
        {
          id: 'button',
          kind: 'button',
          label: 'Apply',
          action: { kind: 'apply_settings', transactionId: 'old' },
        },
      ],
    }),
  );
  assert.throws(() =>
    decodePanel({
      ...example,
      ui: [{ id: 'count', kind: 'stat', parent: 'missing', label: 'x', value: 'x' }],
    }),
  );
});

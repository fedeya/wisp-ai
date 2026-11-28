import * as NodeServices from '@effect/platform-node/NodeServices';
import { layer } from '@effect/vitest';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Effect, Schema } from 'effect';
import { panelContent } from '@wisp/agent/contract/panels';
import { PanelRepository } from '../src/panels/repo.ts';
import { temporaryDatabase, withStorage } from './storage-fixture.ts';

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

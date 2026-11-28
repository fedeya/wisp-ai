import * as NodeServices from '@effect/platform-node/NodeServices';
import { layer } from '@effect/vitest';
import { test } from 'vitest';
import assert from 'node:assert/strict';
import { Effect } from 'effect';
import type { MemorySlot } from '@wisp/agent/contract/memory';
import { characterIdentity } from '../src/chat/context.ts';
import { MemoryRepository } from '../src/memory/repo.ts';
import { temporaryDatabase, withStorage } from './storage-fixture.ts';

const read = (slot: MemorySlot, owner: string) =>
  Effect.flatMap(MemoryRepository, (memory) => memory.read({ slot, owner }));
const update = (slot: MemorySlot, owner: string, key: string, text?: string) =>
  Effect.flatMap(MemoryRepository, (memory) =>
    memory.update(
      { slot, owner },
      text === undefined ? { operation: 'remove', key } : { operation: 'save', key, text },
    ),
  );

layer(NodeServices.layer)('MemoryRepository', (it) => {
  it.effect(
    'memory survives new repository instances, isolates characters, and serializes concurrent updates',
    () =>
      Effect.gen(function* () {
        const file = yield* temporaryDatabase;
        yield* withStorage(
          file,
          Effect.all(
            [
              update(
                'character',
                'mage',
                'guide',
                'Following Guide A, chapter 2; reported by the user.',
              ),
              update('character', 'mage', 'goal', 'Explore Durotar'),
              update('character', 'warrior', 'guide', 'Following Guide B'),
              update('preferences', 'local-player', 'pace', 'Prefers exploration'),
            ],
            { concurrency: 'unbounded' },
          ),
        );
        yield* withStorage(
          file,
          Effect.gen(function* () {
            assert.equal((yield* read('character', 'mage')).length, 2);
            assert.equal((yield* read('character', 'warrior'))[0]?.text, 'Following Guide B');
            yield* update('character', 'mage', 'guide', 'Stopped following Guide A');
            assert.equal(
              (yield* read('character', 'mage')).filter((entry) => entry.key === 'guide').length,
              1,
            );
            yield* update('character', 'mage', 'guide');
          }),
        );
        yield* withStorage(
          file,
          Effect.gen(function* () {
            assert.equal((yield* read('character', 'mage')).length, 1);
            assert.equal(
              (yield* read('preferences', 'local-player'))[0]?.text,
              'Prefers exploration',
            );
            const escaped = yield* Effect.exit(update('character', 'mage', '../escape', 'bad'));
            assert.equal(escaped._tag, 'Failure');
            const oversized = yield* Effect.exit(
              update('character', 'mage', 'oversized', 'x'.repeat(1001)),
            );
            assert.equal(oversized._tag, 'Failure');
          }),
        );
      }),
    30_000,
  );
});

test('character memory identity distinguishes characters and rejects missing identity', () => {
  const context = (name: string) => ({
    sections: {
      character: { status: 'available', data: { name, realm: 'Realm', game: 'WoW Forever' } },
    },
  });
  assert.notEqual(characterIdentity(context('Mage')), characterIdentity(context('Warrior')));
  assert.equal(characterIdentity(undefined), undefined);
});

import { expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer } from 'effect';
import { asSchema } from 'ai';
import * as Capabilities from '../src/config/capabilities.ts';
import * as Memory from '../src/contract/memory.ts';
import { authored, assembleTools } from '../src/execution/turn-tools.ts';
import { localMemory } from '../src/wisp/agent-memory.ts';
import type { MemoryEdit } from '../src/contract/memory.ts';

it.effect('memory uses an injected host and validates Effect Schema tools', () =>
  Effect.gen(function* () {
    let entries = [{ key: 'guide', text: 'Guide A', updatedAt: '2026-11-07' }];
    const edits: MemoryEdit[] = [];
    const memory = localMemory(
      'character',
      Memory.Service.of({
        characterKey: (session) => Effect.succeed(session === 'unknown' ? null : 'mage'),
        read: () => Effect.sync(() => entries),
        update: (session, slot, edit) =>
          Effect.sync(() => {
            expect(session).toBe('new-session');
            expect(slot).toBe('character');
            edits.push(edit);
            if (edit.operation === 'remove') entries = [];
            return entries;
          }),
      }),
    );
    const capabilities = yield* Effect.flatMap(
      Capabilities.Service,
      (settings) => settings.read,
    ).pipe(
      Effect.provide(
        Capabilities.layerFromFile(() => undefined).pipe(Layer.provide(FileSystem.layerNoop({}))),
      ),
    );
    expect(yield* memory.scope('first', capabilities)).toBe('mage');
    expect(yield* memory.scope('unknown', capabilities)).toBeNull();
    expect(yield* memory.recall('new-session')).toContain('Guide A');

    const direct = memory.tools();
    expect(Object.keys(direct)).toEqual(['character__save_memory', 'character__remove_memory']);
    const { character__save_memory: save, character__remove_memory: remove } = direct;
    if (!save || !remove) return yield* Effect.die(new Error('Missing memory tools'));
    // Building the direct SDK tools and producing the deferred schema use the same contract.
    const { tools } = yield* assembleTools({
      session: 'new-session',
      signal: yield* Effect.abortSignal,
      direct,
      deferred: [],
      skills: [],
    });
    const directSave = tools.character__save_memory?.inputSchema;
    if (!directSave) return yield* Effect.die(new Error('Missing SDK memory tool schema'));
    const saveTool = authored('character__save_memory', save);
    expect(saveTool.inputSchema).toMatchObject({
      properties: { key: { pattern: '^[a-zA-Z0-9_-]{1,64}$' }, text: { maxLength: 1000 } },
      required: ['key', 'text'],
    });
    expect(
      yield* Effect.promise(() => Promise.resolve(asSchema(directSave).jsonSchema)),
    ).toMatchObject({
      properties: { key: { pattern: '^[a-zA-Z0-9_-]{1,64}$' }, text: { maxLength: 1000 } },
    });
    const call = { session: 'new-session', callId: 'call' };
    const invalid = yield* Effect.flip(saveTool.run({ key: '../bad', text: 'Guide B' }, call));
    expect(invalid).toMatchObject({ _tag: 'ToolError' });
    expect(invalid.message).toContain('Invalid input');
    yield* saveTool.run({ key: 'guide', text: 'Guide B' }, call);
    yield* authored('character__remove_memory', remove).run({ key: 'guide' }, call);
    expect(edits).toEqual([
      { operation: 'save', key: 'guide', text: 'Guide B' },
      { operation: 'remove', key: 'guide' },
    ]);
    expect(yield* memory.recall('new-session')).toBeNull();
  }).pipe(Effect.scoped),
);

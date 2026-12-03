import { describe, expect, it } from '@effect/vitest';
import type { Chat } from '#/session';
import { migrateReplies } from '../../src/migrations/replies.ts';

/** A chat with one legacy reply of `text`. */
const reply = (text: string): Chat => ({
  id: 'chat',
  owner: 'game',
  title: 'Test',
  status: 'idle',
  activity: [],
  messages: [{ role: 'assistant', text }],
});

const migrated = (text: string) => {
  const { chats } = migrateReplies([reply(text)]);
  const [message] = chats[0]?.messages ?? [];
  return message?.role === 'assistant' ? message : undefined;
};

describe('migrateReplies', () => {
  it('turns each legacy link form into a reference', () => {
    const message = migrated(
      [
        '|cffffffff|Hitem:19019:0|h[Thunderfury]|h|r',
        '[Frostbolt](spell:116)',
        '[Orgrimmar](map:1454)',
        '[Barrens](map:1413:45:62.5)',
        '[Nova](macro:4e6f7661)',
        '|Hworldmap:1411:4500:6250|h[Durotar]|h',
      ].join(' '),
    );
    expect(message?.text).toBe(
      '[[ref:ref1]] [[ref:ref2]] [[ref:ref3]] [[ref:ref4]] [[ref:ref5]] [[ref:ref6]]',
    );
    expect(message?.references).toEqual({
      ref1: { kind: 'item', id: 19_019, label: 'Thunderfury', payload: 'item:19019:0' },
      ref2: { kind: 'spell', id: 116, label: 'Frostbolt' },
      ref3: { kind: 'map', label: 'Orgrimmar', mapId: 1454 },
      ref4: { kind: 'map', label: 'Barrens', mapId: 1413, x: 45, y: 62.5 },
      ref5: { kind: 'macro', label: 'Nova', name: 'Nova' },
      ref6: { kind: 'map', label: 'Durotar', mapId: 1411, x: 45, y: 62.5 },
    });
  });

  it('leaves links inside code as they are', () => {
    const message = migrated('`[Frostbolt](spell:116)` and ```\n[Nova](macro:4e6f7661)\n```');
    expect(message?.text).toBe('`[Frostbolt](spell:116)` and ```\n[Nova](macro:4e6f7661)\n```');
    expect(message?.references).toEqual({});
  });
});

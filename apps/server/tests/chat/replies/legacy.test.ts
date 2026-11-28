import { expect, test } from 'vitest';
import { LegacyReplyStream } from '../../../src/chat/replies/legacy.ts';

test('a skipped event records why, and at most eight reasons are kept', () => {
  const reply = new LegacyReplyStream();
  reply.feed(
    [
      '{"type":"unknown"}',
      '{"type":"text_delta","text":1}',
      '5',
      'null',
      '{"type":"conversation_title","title":""}',
      '{"type":"reference","key":"__proto__","kind":"spell","id":1,"label":"Nova"}',
      '{"type":"text_delta","text":"Hola"} trailing',
      '{ broken',
      '{"type":"ui_node","node":{"id":"a","kind":"bogus"}}',
    ].join('\n') + '\n',
  );
  reply.finish();
  expect(reply.errors).toEqual([
    'Unknown reply event',
    'Unknown reply event',
    'Unknown reply event',
    'Invalid reply event',
    'Invalid reply event',
    'Invalid reply event',
    'Ignored trailing data after reply event',
    'Invalid reply event',
  ]);
  expect(reply.view()).toMatchObject({ text: 'Hola', ui: [], references: {}, streaming: false });
});

test('trailing data after an event is cut at its closing brace, outside strings', () => {
  const reply = new LegacyReplyStream();
  reply.feed('  {"type":"text_delta","text":"😀 {\\"}"}} junk}\n');
  reply.finish();
  expect(reply.view().text).toBe('😀 {"}');
  expect(reply.errors).toEqual(['Ignored trailing data after reply event']);
});

const reference = (id: number) =>
  JSON.stringify({ type: 'reference', key: 'toString', kind: 'spell', id, label: 'Nova' }) + '\n';

test('a reference key keeps its first meaning and the catalog stays a plain record', () => {
  const reply = new LegacyReplyStream();
  reply.feed(reference(122) + reference(122) + reference(116));
  reply.finish();
  expect(reply.view().references).toEqual({
    toString: { kind: 'spell', id: 122, label: 'Nova' },
  });
  expect(reply.errors).toEqual(['Invalid reply event']);
});

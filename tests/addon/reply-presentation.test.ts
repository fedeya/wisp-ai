import { assert, test, expect } from 'vitest';
import { Effect } from 'effect';
import { newChat } from '@wisp/server/chat-lifecycle';
import { applyEvent } from '@wisp/server/events';
import { ReplyProjection } from '@wisp/server/reply-projection';
import { replyContent } from '../../apps/server/src/chat/replies/content.ts';
import { createLuaRuntime } from './lua-runtime.ts';

test('Eve presentation parts reach the shared Lua view with source, order and reference identity intact', async () => {
  let chat = newChat('presentation', 'offline');
  const projection = new ReplyProjection();
  const emit = (type: string, data: Record<string, unknown>) => {
    chat = applyEvent(chat, { type, data }, projection, Date.now()).chat;
  };
  const before =
    '# Antes\n\n~~~text\n[[ref:example]]\n~~~\n\nA|B\n---|---\n' + '[[ref:nova]]|20\n'.repeat(25);
  const after = '**Después** \\[[ref:escaped]]';
  emit('content.completed', { partId: 'before', kind: 'text', value: before });
  emit('call.requested', {
    callId: 'panel',
    capability: { kind: 'tool', name: 'wisp__present_ui' },
  });
  const accepted = await Effect.runPromise(
    Effect.fromResult(
      projection.reserve('panel', {
        nodes: [
          {
            id: 'markdown_table_1',
            kind: 'comparison',
            unit: 'DPS',
            items: [
              { id: 'a', label: 'A', value: 10 },
              { id: 'b', label: 'B', value: 20 },
            ],
          },
        ],
        references: { nova: { kind: 'spell', id: 122, label: 'Nova' } },
      }),
    ),
  );
  emit('call.settled', { callId: 'panel', outcome: 'completed', output: accepted });
  emit('content.completed', { partId: 'after', kind: 'text', value: after });
  const first = chat.messages[0];
  if (!first) {
    throw new Error('Expected the chat to hold a reply message');
  }
  const message = replyContent(first);
  assert(message, 'the reply must be visible');
  expect(message.text).toBe(before + after);
  expect(message.parts?.map((part) => part.type)).toEqual(['text', 'ui', 'text']);
  expect(chat.activity).toEqual([]);

  const runtime = createLuaRuntime();
  const { run } = runtime;
  try {
    runtime.runFile('addon/tests/wow-ui-stub.lua');
    run('ns = { db = {} }');
    for (const file of [
      'Namespace',
      'Shared/Text',
      'UI/Widgets',
      'UI/RichUI',
      'UI/EmojiData',
      'UI/Emoji',
      'UI/MessageFormat',
      'Markdown/Syntax',
      'Markdown/Block',
      'Markdown/Parser',
      'Markdown/Cache',
      'Markdown/Links',
      'Markdown/InlineRenderer',
      'Markdown/ReplyView',
    ]) {
      runtime.loadAddonFile(`${file}.lua`);
    }
    runtime.setGlobal('message', message);
    run(`
      local signature = ns.UI.RichSignature(message)
      local view = ns.Markdown.ReplyView.Project(message)
      for _ = 1, 2000 do
        if not view._markdownPending then break end
        ns.Markdown.Cache.Step()
        view = ns.Markdown.ReplyView.Project(message)
      end
      assert(not view._markdownPending, 'syntax must complete')
      assert(ns.UI.RichSignature(message) == signature, 'canonical reply was mutated')
      assert(view.text == message.text and view.references == message.references)
      assert(#view.parts == 5 and #view.ui == 2)
      assert(view.parts[1].style == 'heading')
      assert(view.parts[2].style == 'code')
      assert(view.parts[2].text:find('[[ref:example]]', 1, true), 'code must remain literal')
      assert(view.parts[3].id == 'markdown_table_2', 'Markdown IDs must avoid native panels')
      assert(view.parts[4].id == 'markdown_table_1')
      assert(view.parts[5].text:find('[[ref:escaped]]', 1, true), 'escaped reference was interpreted')
      assert(view.ui[1] == message.ui[1] and view.ui[1].kind == 'comparison')
      assert(#view.ui[2]._markdownRows == 25, 'rows must reach the Lua paginator')
      assert(view.ui[2].rows[1][1]:find('|Hspell:122|h[Nova]|h', 1, true), 'verified reference changed')
    `);
  } finally {
    runtime.close();
  }
});

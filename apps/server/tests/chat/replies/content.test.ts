import { describe, expect, it } from 'vitest';
import type { Message } from '#/session';
import {
  carryReplyPreview,
  hideReplyPreview,
  reviseReplyMessage,
  replyContent,
  replyPresentationProgress,
  showReplyPreview,
} from '../../../src/chat/replies/content.ts';

const reply = (text: string): Message => ({
  id: 'reply',
  role: 'assistant',
  phase: 'reply',
  replyFormat: 'text',
  text,
  parts: [{ type: 'text', text }],
  streaming: true,
});

const legacy = (rawReply: string): Message => ({ role: 'assistant', text: '', rawReply });
/** A change made to a reply after its turn. */
const button = (message: Message): Message => ({ ...message, text: message.text + '!' });

describe('replyContent', () => {
  it('shows nothing for a hidden reply, then its preview instead of its source', () => {
    const empty = reply('');
    hideReplyPreview(empty);
    // Each revision of the message replaces it and keeps its preview.
    const message = { ...empty, text: 'Hola' };
    carryReplyPreview(empty, message);
    expect(replyContent(message)).toBeNull();
    expect(replyPresentationProgress(message)).toBeUndefined();

    showReplyPreview(message, { ...message }, { id: 'call', label: 'Creating panel' });
    const longer = { ...message, text: 'Hola, mundo' };
    carryReplyPreview(message, longer);
    expect(replyContent(longer)).toMatchObject({ text: 'Hola' });
    expect(replyContent(longer)).not.toHaveProperty('replyFormat');
    expect(replyPresentationProgress(longer)).toEqual({ id: 'call', label: 'Creating panel' });
  });

  it('changes a shown preview the way a revision after the turn changes its message', () => {
    const message = reply('Applied');
    showReplyPreview(message, { ...message });
    const revised = reviseReplyMessage(message, button);
    expect(revised.text).toBe('Applied!');
    expect(replyContent(revised)).toMatchObject({ text: 'Applied!' });
    // A hidden reply stays hidden.
    const hidden = reply('');
    hideReplyPreview(hidden);
    expect(replyContent(reviseReplyMessage(hidden, button))).toBeNull();
  });

  it('shows the source of a reply without a preview, bounded without splitting a surrogate pair', () => {
    const text = 'a'.repeat(19_999) + '🧙' + 'b';
    const content = replyContent(reply(text));
    expect(content?.text).toBe('a'.repeat(19_999));
    expect(content?.parts).toEqual([{ type: 'text', text: 'a'.repeat(19_999) }]);
  });

  it('decodes a historical NDJSON reply, or says it cannot be displayed', () => {
    expect(replyContent(legacy('{"type":"text_delta","text":"Hola"}\n'))).toMatchObject({
      role: 'assistant',
      text: 'Hola',
      streaming: false,
    });
    expect(replyContent(legacy('{"type":"no_tip"}\n'))).toBeNull();
    expect(replyContent(legacy('{"type":"text_delta","text":1}\n'))).toMatchObject({
      role: 'system',
      text: 'The reply could not be displayed. Please try again.',
    });
  });
});

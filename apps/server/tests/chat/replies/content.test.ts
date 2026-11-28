import { describe, expect, it } from 'vitest';
import type { Message } from '../../../src/chat/chat.ts';
import {
  hideReplyPreview,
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

describe('replyContent', () => {
  it('shows nothing for a hidden reply, then its preview instead of its source', () => {
    const message = reply('');
    hideReplyPreview(message);
    message.text = 'Hola';
    expect(replyContent(message)).toBeNull();
    expect(replyPresentationProgress(message)).toBeUndefined();

    showReplyPreview(message, { ...message }, { id: 'call', label: 'Creating panel' });
    message.text = 'Hola, mundo';
    expect(replyContent(message)).toMatchObject({ text: 'Hola' });
    expect(replyContent(message)).not.toHaveProperty('replyFormat');
    expect(replyPresentationProgress(message)).toEqual({ id: 'call', label: 'Creating panel' });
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

// @effect-migrated
import { replaceChat } from '#/session';
import type { Chat, Message, ReplyPreview, Session } from '#/session';
import { LegacyReplyStream } from './legacy.ts';

export type { PresentationProgress } from '#/session';

/** Revises a reply message with `f`; its shown preview, if any, changes the same way. */
export type ReviseReply = (message: Message, f: (message: Message) => Message) => Message;

/**
 * `session` with its chat `id` replaced by what `f` returns, as after its
 * turn, when the player's action adds a button to a reply. A reply message
 * `f` revises with `revise` keeps its preview, which changes the same way.
 */
export function reviseReplies(
  session: Session,
  id: string,
  f: (chat: Chat, revise: ReviseReply) => Chat,
): Session {
  const known = session.replyPreviews.get(id);
  const previews = new Map(known ?? []);
  const revise: ReviseReply = (message, g) => {
    const next = g(message);
    const preview = previews.get(message);
    if (preview) {
      previews.delete(message);
      previews.set(
        next,
        preview.kind === 'shown' ? { ...preview, message: g(preview.message) } : preview,
      );
    }
    return next;
  };
  const [, next] = replaceChat(session, id, (chat) => f(chat, revise));
  return known === undefined
    ? next
    : { ...next, replyPreviews: new Map(next.replyPreviews).set(id, previews) };
}

/** The presentation the reply message's preview is creating, if any. */
export const replyPresentationProgress = (preview: ReplyPreview | undefined) =>
  preview?.kind === 'shown' ? preview.presentation : undefined;

/** The longest text a displayed reply carries, in UTF-16 code units. */
const DISPLAY_TEXT_LIMIT = 20_000;

/** The first `limit` code units of `text`, without a trailing lone high surrogate. */
const bound = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');

/**
 * Decodes a reply message, as its `preview` shows it when it has one, for
 * transport and restored model history, or `null` when there is nothing to
 * show yet. Markdown stays text.
 */
export function replyContent(original: Message, preview?: ReplyPreview): Message | null {
  if (preview?.kind === 'hidden') {
    return null;
  }
  const { rawReply, replyFormat, ...message } = preview?.message ?? original;
  if (message.role === 'assistant' && replyFormat === 'text') {
    if (!message.text && !message.ui?.length) {
      return null;
    }
    let remaining = DISPLAY_TEXT_LIMIT;
    const parts = message.parts?.map((part) => {
      if (part.type !== 'text') {
        return part;
      }
      const text = bound(part.text, remaining);
      remaining -= text.length;
      return { ...part, text };
    });
    return { ...message, text: bound(message.text, DISPLAY_TEXT_LIMIT), parts };
  }
  if (message.role === 'assistant' && rawReply !== undefined) {
    if (message.streaming) {
      if (!message.text && !message.ui?.length) {
        return null;
      }
    } else {
      const reply = new LegacyReplyStream();
      reply.feed(rawReply);
      reply.finish();
      const view = reply.view();
      if (!view.text && !view.ui.length) {
        if (!reply.errors.length) {
          return null;
        }
        return {
          ...message,
          ...view,
          role: 'system',
          text: 'The reply could not be displayed. Please try again.',
        };
      }
      return { ...message, ...view };
    }
  }
  return message;
}

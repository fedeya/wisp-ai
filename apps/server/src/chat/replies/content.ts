// @effect-migrated
import type { Message } from '../chat.ts';
import { LegacyReplyStream } from '../../reply/legacy-reply.ts';

/** A presentation the reply is still creating, shown as a progress row while the turn runs. */
export interface PresentationProgress {
  readonly id: string;
  readonly label: string;
}

/**
 * What a streaming reply message shows instead of its source: nothing yet, or
 * a copy taken when its changes were last published. Previews are ephemeral;
 * the message itself always keeps its canonical text and parts in full.
 */
type Preview =
  | { readonly kind: 'hidden' }
  | {
      readonly kind: 'shown';
      readonly message: Message;
      readonly presentation: PresentationProgress | undefined;
    };

const previews = new WeakMap<Message, Preview>();

/** Hides a reply message until its first preview is shown. */
export function hideReplyPreview(message: Message) {
  previews.set(message, { kind: 'hidden' });
}

/** Shows `preview` in place of the reply message, with the presentation it is creating. */
export function showReplyPreview(
  message: Message,
  preview: Message,
  presentation?: PresentationProgress,
) {
  previews.set(message, { kind: 'shown', message: preview, presentation });
}

/** The presentation the reply message's preview is creating, if any. */
export function replyPresentationProgress(message: Message) {
  const preview = previews.get(message);
  return preview?.kind === 'shown' ? preview.presentation : undefined;
}

/** The longest text a displayed reply carries, in UTF-16 code units. */
const DISPLAY_TEXT_LIMIT = 20_000;

/** The first `limit` code units of `text`, without a trailing lone high surrogate. */
const bound = (text: string, limit: number) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');

/**
 * Decodes a reply message for transport and restored model history, or `null`
 * when there is nothing to show yet. Markdown stays text.
 */
export function replyContent(original: Message): Message | null {
  const preview = previews.get(original);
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

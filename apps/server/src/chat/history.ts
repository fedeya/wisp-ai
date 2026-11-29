// @effect-migrated
import { Option, Schema } from 'effect';
import { applyEvent } from './events.ts';
import type { EngineEvent } from '@wisp/agent/engine';
import type { Chat, Message } from '#/session';
import { ReplyProjection } from './replies/projection.ts';

/** The parts of a delivered turn's input, as far as they are known. */
const decodeDelivered = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({ kind: Schema.optional(Schema.Unknown), text: Schema.optional(Schema.Unknown) }),
  ),
);
/** The player's text a turn delivered. */
const deliveredText = (parts: unknown) =>
  Option.getOrElse(decodeDelivered(parts), () => [])
    .filter((part) => part.kind === 'text')
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('\n');

/**
 * The chat's visible messages rebuilt from its session's events, replayed at
 * `now`, or null when the events do not match the messages it has.
 */
export function rebuildHistory(
  chat: Chat,
  events: readonly EngineEvent[],
  now: number,
): readonly Message[] | null {
  let rebuilt: Chat = { ...chat, usage: undefined, messages: [], activity: [] };
  const users = chat.messages.filter((m) => m.role === 'user');
  let userIndex = 0;
  const parts = new ReplyProjection();
  for (const event of events) {
    if (event.type === 'delivery.consumed') {
      const text = deliveredText(event.data.parts);
      if (text) {
        rebuilt = parts.beginTurn(rebuilt);
        const original = users[userIndex++];
        if (!original || original.text !== text) {
          return null;
        }
        rebuilt = {
          ...rebuilt,
          messages: [
            ...rebuilt.messages,
            { ...original, id: original.id || chat.id + '-user-' + userIndex },
          ],
        };
      }
    } else {
      rebuilt = applyEvent(rebuilt, event, parts, now).chat;
    }
  }
  rebuilt = parts.finish(rebuilt);
  parts.flush(now, true);
  // Never replace local history if a snapshot is incomplete or differs from it.
  if (userIndex !== users.length || !userIndex) {
    return null;
  }
  if (
    rebuilt.messages.filter((m) => m.role === 'assistant' && m.phase !== 'narration').length <
    chat.messages.filter((m) => m.role === 'assistant').length
  ) {
    return null;
  }
  return rebuilt.messages;
}

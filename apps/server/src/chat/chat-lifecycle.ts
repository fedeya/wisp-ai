// @effect-migrated
import { Result, Schema } from 'effect';
import type { Chat, ChatStatus } from '#/session';

/** A turn cannot begin: the conversation already runs one. */
export class TurnAlreadyRunning extends Schema.TaggedError<TurnAlreadyRunning>()(
  'TurnAlreadyRunning',
  { message: Schema.String },
) {}

export function newChat(id: string, owner: string, now = Date.now()): Chat {
  return {
    id,
    owner,
    title: 'New conversation',
    messages: [],
    activity: [],
    status: 'idle',
    lastActivityAt: now,
  };
}

/** The player's turn as a chat begins it. */
export interface TurnStart {
  readonly owner: string;
  readonly characterKey: string | undefined;
  readonly text: string;
  /** The id of the player's message; a retry passes the failed one's. */
  readonly messageId: string;
  readonly now: number;
}

/** The chat working on the player's message, unless it already runs a turn. */
export function beginTurn(
  chat: Chat,
  { owner, characterKey, text, messageId, now }: TurnStart,
): Result.Result<Chat, TurnAlreadyRunning> {
  if (chat.status === 'working') {
    return Result.fail(
      new TurnAlreadyRunning({ message: 'A turn is already running for this conversation.' }),
    );
  }
  const retrying = chat.status === 'error';
  const previous = chat.messages.findLast((message) => message.role === 'user');
  return Result.succeed({
    ...chat,
    status: 'working',
    activity: [],
    owner,
    characterKey,
    historyVersion: 3,
    lastUsedAt: now,
    lastActivityAt: now,
    messages:
      !retrying || previous?.id !== messageId
        ? [...chat.messages, { id: messageId, role: 'user', text }]
        : chat.messages,
  });
}
export function isWorking(chat: Chat) {
  return chat.status === 'working';
}
/**
 * The chat opened by the player: an automatic suggestion becomes an ordinary
 * conversation, and it is read. Only a chat that is not working is opened.
 */
export function openChat(chat: Chat, now = Date.now()): Chat {
  const opened = chat.proactive
    ? { ...chat, proactive: false, dismissed: true, titleGenerated: !!chat.routineId }
    : chat;
  return { ...opened, unread: false, lastUsedAt: now };
}
export function promoteChat(chat: Chat): Chat {
  return { ...chat, inline: false, titleGenerated: false };
}
export function settleTurn(
  chat: Chat,
  status: Exclude<ChatStatus, 'idle' | 'working'>,
  now = Date.now(),
): Chat {
  const settled = cancelRunningCalls({ ...chat, status, lastActivityAt: now });
  return settled.usage ? { ...settled, usage: { ...settled.usage, compacting: false } } : settled;
}
/** A turn that stops mid-call never settles that call; don't leave it running. */
export function cancelRunningCalls<C extends Pick<Chat, 'activity' | 'messages'>>(chat: C): C {
  return {
    ...chat,
    activity: chat.activity.map((call) =>
      call.status === 'running' ? { ...call, status: 'cancelled' } : call,
    ),
    messages: chat.messages.map((message) =>
      message.tool?.status === 'running'
        ? { ...message, tool: { ...message.tool, status: 'cancelled' } }
        : message,
    ),
  };
}

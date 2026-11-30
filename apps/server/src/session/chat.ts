// @effect-migrated
import { Schema } from 'effect';
import { uiNode } from '@wisp/agent/contract/ui-schema';
import { referenceSchema } from '@wisp/agent/contract/rich-reference';

// A chat is a value: whatever changes one stores a new chat in `SessionState`.

/** A count the chat keeps: a finite number that is not negative. */
const Count = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

export const ChatStatus = Schema.Literals([
  'idle',
  'working',
  'interrupted',
  'needs_input',
  'cancelled',
  'done',
  'error',
]);
export type ChatStatus = typeof ChatStatus.Type;

/** A tool call of the chat's turn, as the player sees it. */
export const Activity = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  label: Schema.String,
  status: Schema.String,
  detail: Schema.optional(Schema.String),
});
export type Activity = typeof Activity.Type;

/** A part of a reply message: its text, or a UI component it shows there. */
export const ReplyPart = Schema.Union([
  Schema.Struct({ type: Schema.Literal('text'), text: Schema.String }),
  Schema.Struct({ type: Schema.Literal('ui'), id: Schema.String }),
]);
export type ReplyPart = typeof ReplyPart.Type;

export const Message = Schema.Struct({
  id: Schema.optional(Schema.String),
  role: Schema.Literals(['user', 'assistant', 'system', 'tool']),
  text: Schema.String,
  // System notices the addon can show in the game's language; `text` stays the fallback.
  notice: Schema.optional(Schema.Literal('noProvider')),
  // Exact final-answer source, independent of parser/display limits. Never reasoning.
  rawReply: Schema.optional(Schema.String),
  replyFormat: Schema.optional(Schema.Literal('text')),
  tool: Schema.optional(
    Schema.Struct({
      ...Activity.fields,
      inputPreview: Schema.optional(Schema.String),
      resultPreview: Schema.optional(Schema.String),
    }),
  ),
  phase: Schema.optional(Schema.String),
  references: Schema.optional(Schema.Record(Schema.String, referenceSchema)),
  ui: Schema.optional(Schema.Array(uiNode)),
  parts: Schema.optional(Schema.Array(ReplyPart)),
  streaming: Schema.optional(Schema.Boolean),
});
export type Message = typeof Message.Type;

/** The context a chat's model calls used, as far as the engine reported it. */
export const ChatUsage = Schema.Struct({
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count,
  contextTokens: Schema.optional(Count),
  compactions: Count,
  compacting: Schema.Boolean,
});
export type ChatUsage = typeof ChatUsage.Type;

export const Chat = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.String,
  owner: Schema.String,
  status: ChatStatus,
  messages: Schema.Array(Message),
  activity: Schema.Array(Activity),
  modelSettings: Schema.optional(Schema.Struct({ model: Schema.String, effort: Schema.String })),
  modelRequestId: Schema.optional(Schema.String),
  modelError: Schema.optional(Schema.String),
  usage: Schema.optional(ChatUsage),
  titleGenerated: Schema.optional(Schema.Boolean),
  agentSession: Schema.optional(Schema.String),
  characterKey: Schema.optional(Schema.String),
  unread: Schema.optional(Schema.Boolean),
  historyVersion: Schema.optional(Schema.Finite),
  lastUsedAt: Schema.optional(Schema.Finite),
  lastActivityAt: Schema.optional(Schema.Finite),
  inline: Schema.optional(Schema.Boolean),
  proactive: Schema.optional(Schema.Boolean),
  routineId: Schema.optional(Schema.String),
  tipSkipped: Schema.optional(Schema.Boolean),
  dismissed: Schema.optional(Schema.Boolean),
  lastUIResult: Schema.optional(Schema.Unknown),
});
export type Chat = typeof Chat.Type;

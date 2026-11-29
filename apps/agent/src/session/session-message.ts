// @effect-migrated
import { Schema, SchemaTransformation } from 'effect';

/**
 * Wisp's session log format (`wisp-1`), as `agent_entries.data` stores it.
 *
 * It belongs to Wisp, not to the AI SDK: plain JSON, unions tagged by `type`,
 * so any runtime can read and write it. The engine converts it to the model
 * library's messages only when it replays a session (`replay.ts`). Its shape
 * follows opencode's session messages (`packages/schema/src/session-message.ts`).
 *
 * New kinds of entries or parts can be added later; the existing ones change
 * only with a new format version.
 */
export const FORMAT = 'wisp-1';

/**
 * Provider-owned replay data, keyed by provider (`anthropic`, `openai`, ...):
 * reasoning signatures, encrypted reasoning, item IDs. Stored and sent back
 * as is, and only to the model that produced it.
 */
export const Native = Schema.Record(Schema.String, Schema.Unknown);
export type Native = typeof Native.Type;

const native = Schema.optionalKey(Native);

/** What the player wrote, and nothing else. */
export const User = Schema.Struct({
  type: Schema.tag('user'),
  content: Schema.Array(Schema.Struct({ type: Schema.tag('text'), text: Schema.String })),
});
export type User = typeof User.Type;

/** A named piece of a turn's context, such as `game_context`, as data. */
export const ContextBlock = Schema.Struct({ name: Schema.String, data: Schema.Unknown });
export type ContextBlock = typeof ContextBlock.Type;

/** A message of the chat from before its session started. */
export const HistoryLine = Schema.Struct({
  role: Schema.Literals(['user', 'assistant']),
  text: Schema.String,
});
export type HistoryLine = typeof HistoryLine.Type;

/**
 * What Wisp adds to a turn for the model, which the player did not write. The
 * model reads it together with the player message that follows it.
 */
export const Synthetic = Schema.Union([
  /** The player's saved memory, sent again whenever it changes. */
  Schema.Struct({ type: Schema.tag('synthetic'), kind: Schema.tag('memory'), text: Schema.String }),
  /** The game and chat as they were when the player sent the turn. */
  Schema.Struct({
    type: Schema.tag('synthetic'),
    kind: Schema.tag('context'),
    blocks: Schema.Array(ContextBlock),
  }),
  /** The chat's visible messages, for a session that starts in a chat that has some. */
  Schema.Struct({
    type: Schema.tag('synthetic'),
    kind: Schema.tag('history'),
    messages: Schema.Array(HistoryLine),
  }),
]);
export type Synthetic = typeof Synthetic.Type;

const partOptions = Schema.optionalKey(Schema.Record(Schema.String, Schema.JsonObject));
const ProviderReference = Schema.Record(Schema.String, Schema.String);
const FileId = Schema.Union([Schema.String, ProviderReference]);

/**
 * A content output's parts as the AI SDK checks them before it sends a prompt,
 * for parts that go through the log's JSON: file data is base64 text, a
 * provider reference or inline text, never bytes or a `URL`, which JSON cannot
 * hold.
 */
export const ContentParts = Schema.mutable(
  Schema.Array(
    Schema.Union([
      Schema.Struct({
        type: Schema.tag('text'),
        text: Schema.String,
        providerOptions: partOptions,
      }),
      Schema.Struct({
        type: Schema.tag('file'),
        data: Schema.Union([
          Schema.Struct({ type: Schema.tag('data'), data: Schema.String }),
          Schema.Struct({ type: Schema.tag('reference'), reference: ProviderReference }),
          Schema.Struct({ type: Schema.tag('text'), text: Schema.String }),
        ]),
        mediaType: Schema.String,
        filename: Schema.optionalKey(Schema.String),
        providerOptions: partOptions,
      }),
      Schema.Struct({
        type: Schema.tag('file-data'),
        data: Schema.String,
        mediaType: Schema.String,
        filename: Schema.optionalKey(Schema.String),
        providerOptions: partOptions,
      }),
      Schema.Struct({
        type: Schema.tag('file-url'),
        url: Schema.String,
        mediaType: Schema.optionalKey(Schema.String),
        providerOptions: partOptions,
      }),
      Schema.Struct({ type: Schema.tag('file-id'), fileId: FileId, providerOptions: partOptions }),
      Schema.Struct({
        type: Schema.tag('file-reference'),
        providerReference: ProviderReference,
        providerOptions: partOptions,
      }),
      Schema.Struct({
        type: Schema.tag('image-data'),
        data: Schema.String,
        mediaType: Schema.String,
        providerOptions: partOptions,
      }),
      Schema.Struct({
        type: Schema.tag('image-url'),
        url: Schema.String,
        providerOptions: partOptions,
      }),
      Schema.Struct({
        type: Schema.tag('image-file-id'),
        fileId: FileId,
        providerOptions: partOptions,
      }),
      Schema.Struct({
        type: Schema.tag('image-file-reference'),
        providerReference: ProviderReference,
        providerOptions: partOptions,
      }),
      Schema.Struct({ type: Schema.tag('custom'), providerOptions: partOptions }),
    ]),
  ),
);
export type ContentParts = typeof ContentParts.Type;

/** What the model reads for a content output whose parts the AI SDK would reject. */
export const UNREADABLE_CONTENT = 'The stored tool result is not valid content.';

/** What the model sees of a tool's result. */
export const ToolOutput = Schema.Union([
  Schema.Struct({ type: Schema.tag('text'), text: Schema.String }),
  Schema.Struct({ type: Schema.tag('json'), value: Schema.Unknown }),
  /** Multimodal parts (text, images, files), as the AI SDK's content output carries them. */
  Schema.Struct({ type: Schema.tag('content'), value: ContentParts }),
  /**
   * A logged content output whose parts the AI SDK would reject. It loads, so
   * one damaged result never stops the rest of the session, keeps its value as
   * logged, and replays as an error; nothing logs it under this name.
   */
  Schema.Struct({ type: Schema.tag('content'), value: Schema.Unknown }).pipe(
    Schema.decodeTo(
      Schema.Struct({ type: Schema.tag('unreadable-content'), value: Schema.Unknown }),
      SchemaTransformation.transform({
        decode: ({ value }) => ({ type: 'unreadable-content' as const, value }),
        encode: ({ value }) => ({ type: 'content' as const, value }),
      }),
    ),
  ),
]);
export type ToolOutput = typeof ToolOutput.Type;

/** A call the turn stopped before it finished; replayed as interrupted. */
export const ToolRunning = Schema.Struct({
  status: Schema.tag('running'),
  input: Schema.Unknown,
});
export const ToolCompleted = Schema.Struct({
  status: Schema.tag('completed'),
  input: Schema.Unknown,
  output: ToolOutput,
  native,
});
export const ToolFailed = Schema.Struct({
  status: Schema.tag('error'),
  input: Schema.Unknown,
  error: Schema.String,
  native,
});
export const ToolState = Schema.Union([ToolRunning, ToolCompleted, ToolFailed]);
export type ToolState = typeof ToolState.Type;

export const Text = Schema.Struct({ type: Schema.tag('text'), text: Schema.String, native });
export const Reasoning = Schema.Struct({
  type: Schema.tag('reasoning'),
  text: Schema.String,
  native,
});
export const Tool = Schema.Struct({
  type: Schema.tag('tool'),
  /** The call ID as the model that made it wrote it. */
  id: Schema.String,
  name: Schema.String,
  state: ToolState,
  /** The provider ran the tool itself (such as its web search), not Wisp. */
  providerExecuted: Schema.optionalKey(Schema.Boolean),
  /** Wisp's own data about the call, such as a subagent's session. */
  metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  native,
});
export type Tool = typeof Tool.Type;

export const AssistantPart = Schema.Union([Text, Reasoning, Tool]);
export type AssistantPart = typeof AssistantPart.Type;

/** Why a step ended: the provider's reason, or `interrupted` when the turn stopped it. */
export const Finish = Schema.Literals([
  'stop',
  'length',
  'content-filter',
  'tool-calls',
  'error',
  'other',
  'interrupted',
]);

export const Tokens = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  reasoning: Schema.optionalKey(Schema.Number),
  cacheRead: Schema.optionalKey(Schema.Number),
  cacheWrite: Schema.optionalKey(Schema.Number),
});

/** One model step: its text, reasoning and tool calls with their results. */
export const Assistant = Schema.Struct({
  type: Schema.tag('assistant'),
  content: Schema.Array(AssistantPart),
  finish: Schema.optionalKey(Finish),
  tokens: Schema.optionalKey(Tokens),
  /** Why the step failed, when it did. */
  error: Schema.optionalKey(Schema.String),
  native,
  /** Milliseconds since the epoch. */
  time: Schema.Struct({ created: Schema.Number, completed: Schema.optionalKey(Schema.Number) }),
});
export type Assistant = typeof Assistant.Type;

/**
 * Messages before `keptFrom` (a `seq`) are summarized; the model reads the
 * summary instead. No summary when summarizing failed.
 */
export const Compaction = Schema.Struct({
  type: Schema.tag('compaction'),
  keptFrom: Schema.Number,
  summary: Schema.optionalKey(Schema.String),
});
export type Compaction = typeof Compaction.Type;

/** A message the model reads. */
export const Message = Schema.Union([User, Synthetic, Assistant]);
export type Message = typeof Message.Type;

/** A logged message and the model of the turn that wrote it. */
export interface StoredMessage {
  message: Message;
  model: string;
}

/** One entry of a session's log. */
export const Entry = Schema.Union([User, Synthetic, Assistant, Compaction]);
export type Entry = typeof Entry.Type;

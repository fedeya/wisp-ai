// @effect-migrated
import { Option, Schema } from 'effect';
import type { EngineEvent } from '@wisp/agent/engine';
import type { Chat, ChatUsage } from '#/session';
import type { ReplyProjection } from './replies/projection.ts';
import type { Projected } from './replies/projection.ts';
import { PRESENT_UI_TOOL, SKIP_TIP_TOOL } from '@wisp/agent/contract/reply-presentation';
import { recordContextUsage } from '@wisp/agent/contract/context-usage';
import { safeErrorMessage } from '@wisp/agent/contract/model-errors';

/** The tool a `call.requested` event asks for, as the engine describes it. */
const Capability = Schema.Struct({
  name: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  kind: Schema.optional(Schema.String),
});
const decodeCapability = Schema.decodeUnknownOption(Capability);

/** What a failed call settled with: the model-facing text of its error. */
const CallError = Schema.Struct({ message: Schema.String });
const decodeCallError = Schema.decodeUnknownOption(CallError);

function toolPreview(value: unknown, limit: number): string | undefined {
  const text = typeof value === 'string' ? value.trim() : JSON.stringify(value);
  if (!text || text.length <= limit) {
    return text || undefined;
  }
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/**
 * The chat with the usage `event` reports, if it reports any. The agent's
 * reader edits the usage it is given, so it reads a copy.
 */
function recordUsage(chat: Chat, event: EngineEvent): Projected {
  const reading: { usage?: { -readonly [K in keyof ChatUsage]: ChatUsage[K] } } = chat.usage
    ? { usage: { ...chat.usage } }
    : {};
  const changed = recordContextUsage(reading, event);
  // The reader starts the usage of a chat that has none before it checks what was reported.
  return reading.usage && (changed || !chat.usage)
    ? { chat: { ...chat, usage: reading.usage }, changed }
    : { chat, changed };
}

/** The chat with the tool call `id` changed by `f`, as its activity row and its message. */
function reviseCall(
  chat: Chat,
  id: unknown,
  activity: (call: Chat['activity'][number]) => Chat['activity'][number],
  message: (message: Chat['messages'][number]) => Chat['messages'][number],
): Chat {
  const callIndex = chat.activity.findIndex((c) => c.id === id);
  const messageIndex = chat.messages.findIndex((m) => m.id === 'tool-' + String(id));
  const call = chat.activity[callIndex];
  const entry = chat.messages[messageIndex];
  return {
    ...chat,
    activity: call ? chat.activity.with(callIndex, activity(call)) : chat.activity,
    messages: entry ? chat.messages.with(messageIndex, message(entry)) : chat.messages,
  };
}

/**
 * Applies one of the engine's events to the chat and its reply projection at
 * `now`, which paces the previews a streaming reply publishes:
 * the next chat, and whether it changed visibly.
 */
export function applyEvent(
  chat: Chat,
  event: EngineEvent,
  parts: ReplyProjection,
  now: number,
): Projected {
  const data = event.data;
  if (event.type === 'turn.started') {
    return { chat: parts.beginTurn(chat), changed: false };
  }
  const usage = recordUsage(chat, event);
  if (usage.changed) {
    return usage;
  }
  chat = usage.chat;
  if (event.type === 'call.requested') {
    const cap = Option.getOrUndefined(decodeCapability(data.capability));
    if (cap?.name === PRESENT_UI_TOOL) {
      const next = parts.requestPresentation(chat, String(data.callId), data.input);
      return { chat: next, changed: parts.flush(now) };
    }
    if (cap?.name === SKIP_TIP_TOOL) {
      parts.requestSkipTip(String(data.callId), chat.proactive === true);
      return { chat, changed: false };
    }
    if (cap?.kind !== 'control' && cap?.name !== 'wisp__set_conversation_title') {
      const activity = {
        id: String(data.callId),
        name: cap?.name || 'tool',
        label: cap?.label || cap?.name || 'Working',
        status: 'running',
      };
      return {
        chat: {
          ...chat,
          activity: [...chat.activity, activity],
          messages: [
            ...chat.messages,
            {
              id: 'tool-' + activity.id,
              role: 'tool',
              text: activity.label,
              tool: { ...activity, inputPreview: toolPreview(data.input, 320) },
            },
          ],
        },
        changed: true,
      };
    }
  } else if (event.type === 'call.input') {
    if (typeof data.delta !== 'string') {
      return { chat, changed: false };
    }
    const input = parts.presentationInput(chat, String(data.callId), data.delta, data.name);
    return input.changed ? { chat: input.chat, changed: parts.flush(now) } : input;
  } else if (event.type === 'call.settled') {
    const settled = parts.settlePresentation(
      chat,
      String(data.callId),
      data.output,
      data.outcome === 'completed',
    );
    const status = String(data.outcome);
    const call = settled.activity.find((c) => c.id === data.callId);
    let changed =
      !!call && (call.status !== status || (!!data.label && call.label !== String(data.label)));
    const message = settled.messages.find((m) => m.id === 'tool-' + String(data.callId));
    const tool = message?.tool;
    const label = tool && data.label ? String(data.label) : tool?.label;
    let resultPreview = tool?.resultPreview;
    if (tool) {
      const error = decodeCallError(data.error);
      const result =
        data.output !== undefined
          ? data.output
          : Option.isSome(error)
            ? safeErrorMessage(error.value.message)
            : data.reason;
      resultPreview = toolPreview(result, 720) ?? tool.resultPreview;
      changed ||=
        tool.status !== status || tool.label !== label || tool.resultPreview !== resultPreview;
    }
    const next = reviseCall(
      settled,
      data.callId,
      (call) => (data.label ? { ...call, status, label: String(data.label) } : { ...call, status }),
      (message) =>
        message.tool && label !== undefined
          ? { ...message, text: label, tool: { ...message.tool, status, label, resultPreview } }
          : message,
    );
    return { chat: next, changed: parts.flush(now) || changed };
  } else if (event.type === 'call.progress') {
    const call = chat.activity.find((c) => c.id === data.callId);
    if (call && data.label && call.label !== String(data.label)) {
      const label = String(data.label);
      return {
        chat: reviseCall(
          chat,
          data.callId,
          (call) => ({ ...call, label }),
          (message) =>
            message.tool ? { ...message, text: label, tool: { ...message.tool, label } } : message,
        ),
        changed: true,
      };
    }
  } else if (event.type === 'content.delta') {
    const id = String(data.partId);
    if (typeof data.kind === 'string') {
      parts.kinds.set(id, data.kind);
    }
    if (parts.kinds.get(id) === 'text' && typeof data.delta === 'string') {
      const next = parts.text(chat, id, data.delta, true);
      return { chat: next, changed: parts.flush(now) };
    }
  } else if (event.type === 'content.completed' && data.kind === 'text') {
    const next = parts.text(
      chat,
      String(data.partId),
      typeof data.value === 'string' ? data.value : undefined,
      false,
    );
    return { chat: next, changed: parts.flush(now) };
  } else if (event.type === 'interaction.opened') {
    return chat.status === 'needs_input'
      ? { chat, changed: false }
      : { chat: { ...chat, status: 'needs_input' }, changed: true };
  }
  return { chat, changed: false };
}

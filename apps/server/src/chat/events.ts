// @effect-migrated
import { Option, Schema } from 'effect';
import type { EngineEvent } from '@wisp/agent/engine';
import type { Chat } from '#/session';
import { ReplyProjection } from './replies/projection.ts';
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
 * Applies one of the engine's events to the chat and its reply projection.
 * Says whether the chat changed visibly.
 */
export function applyEvent(chat: Chat, event: EngineEvent, parts: ReplyProjection): boolean {
  const data = event.data;
  if (event.type === 'turn.started') {
    parts.beginTurn();
    return false;
  }
  if (recordContextUsage(chat, event)) {
    return true;
  }
  if (event.type === 'call.requested') {
    const cap = Option.getOrUndefined(decodeCapability(data.capability));
    if (cap?.name === PRESENT_UI_TOOL) {
      parts.requestPresentation(chat, String(data.callId), data.input);
      return parts.flush(chat);
    }
    if (cap?.name === SKIP_TIP_TOOL) {
      parts.requestSkipTip(String(data.callId), chat.proactive === true);
      return false;
    }
    if (cap?.kind !== 'control' && cap?.name !== 'wisp__set_conversation_title') {
      const activity = {
        id: String(data.callId),
        name: cap?.name || 'tool',
        label: cap?.label || cap?.name || 'Working',
        status: 'running',
      };
      chat.activity.push(activity);
      chat.messages.push({
        id: 'tool-' + activity.id,
        role: 'tool',
        text: activity.label,
        tool: { ...activity, inputPreview: toolPreview(data.input, 320) },
      });
      return true;
    }
  } else if (event.type === 'call.input') {
    return typeof data.delta === 'string' &&
      parts.presentationInput(chat, String(data.callId), data.delta, data.name)
      ? parts.flush(chat)
      : false;
  } else if (event.type === 'call.settled') {
    parts.settlePresentation(String(data.callId), data.output, data.outcome === 'completed');
    const call = chat.activity.find((c) => c.id === data.callId);
    let changed =
      !!call &&
      (call.status !== String(data.outcome) || (!!data.label && call.label !== String(data.label)));
    if (call) {
      call.status = String(data.outcome);
      if (data.label) {
        call.label = String(data.label);
      }
    }
    const message = chat.messages.find((m) => m.id === 'tool-' + String(data.callId));
    if (message?.tool) {
      const tool = message.tool;
      const status = String(data.outcome);
      const label = data.label ? String(data.label) : tool.label;
      const error = decodeCallError(data.error);
      const result =
        data.output !== undefined
          ? data.output
          : Option.isSome(error)
            ? safeErrorMessage(error.value.message)
            : data.reason;
      const resultPreview = toolPreview(result, 720) ?? tool.resultPreview;
      changed ||=
        tool.status !== status || tool.label !== label || tool.resultPreview !== resultPreview;
      tool.status = status;
      tool.label = label;
      tool.resultPreview = resultPreview;
      message.text = label;
    }
    return parts.flush(chat) || changed;
  } else if (event.type === 'call.progress') {
    const call = chat.activity.find((c) => c.id === data.callId);
    if (call && data.label && call.label !== String(data.label)) {
      call.label = String(data.label);
      const message = chat.messages.find((m) => m.id === 'tool-' + String(data.callId));
      if (message?.tool) {
        message.tool.label = call.label;
        message.text = call.label;
      }
      return true;
    }
  } else if (event.type === 'content.delta') {
    const id = String(data.partId);
    if (typeof data.kind === 'string') {
      parts.kinds.set(id, data.kind);
    }
    if (parts.kinds.get(id) === 'text' && typeof data.delta === 'string') {
      parts.text(chat, id, data.delta, true);
      return parts.flush(chat);
    }
  } else if (event.type === 'content.completed' && data.kind === 'text') {
    parts.text(
      chat,
      String(data.partId),
      typeof data.value === 'string' ? data.value : undefined,
      false,
    );
    return parts.flush(chat);
  } else if (event.type === 'interaction.opened') {
    const changed = chat.status !== 'needs_input';
    chat.status = 'needs_input';
    return changed;
  }
  return false;
}

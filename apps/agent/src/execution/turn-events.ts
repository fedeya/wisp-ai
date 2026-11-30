// @effect-migrated
import type { TextStreamPart, ToolSet } from 'ai';
import { Option, Schema } from 'effect';
import type { Effect } from 'effect';
import { CONTROL_TOOLS, TOOL_CALL, type assembleTools } from './turn-tools.ts';
import { errorText } from '../contract/errors.ts';
import type { CallInput } from '../tools/tool.ts';
import { stepUsage } from './usage.ts';

/** The stream events the bridge projects into a reply (`chat/events.ts`). */
export interface EngineEvent {
  type: string;
  data: Record<string, unknown>;
}

export type Emit = (event: EngineEvent) => Effect.Effect<unknown>;

type Labels = Pick<Effect.Success<ReturnType<typeof assembleTools>>, 'labels' | 'deferred'>;

/** The input of a `tool_call`: the deferred tool it runs and that tool's input. */
const decodeDeferredCall = Schema.decodeUnknownOption(
  Schema.Struct({ name: Schema.String, input: Schema.optionalKey(Schema.Unknown) }),
);

/**
 * The bridge events of one turn's AI SDK stream. A deferred call is shown as
 * the tool it runs, not as tool_call, and keeps its input for the settled label.
 * Labels read a call's decoded input: the AI SDK's for a direct call it
 * validated, and the model's own, which the tool decodes, otherwise.
 */
export class TurnEvents {
  private texts = new Map<string, string>();
  private inputs = new Map<string, string>();
  private calls = new Map<string, { name: string; input: unknown; call: CallInput }>();
  private tools: Labels;
  constructor(tools: Labels) {
    this.tools = tools;
  }

  private label(name: string) {
    return this.tools.labels.get(name) ?? this.tools.deferred.get(name)?.labels;
  }

  /** The tool a call runs, its input as shown, and that input as its labels read it. */
  private shown(name: string, input: unknown, invalid: boolean) {
    const deferred = name === TOOL_CALL ? decodeDeferredCall(input) : Option.none();
    return Option.match(deferred, {
      onNone: () => ({
        name,
        input,
        call: invalid ? { sent: input } : { decoded: input },
      }),
      onSome: (call) => {
        const sent = call.input ?? {};
        return { name: call.name, input: sent, call: { sent } };
      },
    });
  }

  read(part: TextStreamPart<ToolSet>): EngineEvent[] {
    switch (part.type) {
      case 'text-start':
        this.texts.set(part.id, '');
        return [];
      case 'text-delta':
        this.texts.set(part.id, (this.texts.get(part.id) ?? '') + part.text);
        return [
          { type: 'content.delta', data: { partId: part.id, kind: 'text', delta: part.text } },
        ];
      case 'text-end':
        return [
          {
            type: 'content.completed',
            data: { partId: part.id, kind: 'text', value: this.texts.get(part.id) ?? '' },
          },
        ];
      case 'tool-input-start':
        this.inputs.set(part.id, part.toolName);
        return [];
      case 'tool-input-delta':
        return [
          {
            type: 'call.input',
            data: { callId: part.id, delta: part.delta, name: this.inputs.get(part.id) },
          },
        ];
      case 'tool-call': {
        const call = this.shown(part.toolName, part.input, part.invalid === true);
        this.calls.set(part.toolCallId, call);
        const label = this.label(call.name)?.start(call.call);
        return [
          {
            type: 'call.requested',
            data: {
              callId: part.toolCallId,
              input: call.input,
              capability: {
                name: call.name,
                label,
                kind: CONTROL_TOOLS.has(call.name) ? 'control' : 'tool',
              },
            },
          },
        ];
      }
      case 'tool-result': {
        if (part.preliminary) {
          return [];
        }
        const call = this.calls.get(part.toolCallId);
        const label = call && this.label(call.name)?.complete(call.call, part.output);
        return [
          {
            type: 'call.settled',
            data: {
              callId: part.toolCallId,
              outcome: 'completed',
              output: part.output,
              ...(label ? { label } : {}),
            },
          },
        ];
      }
      case 'tool-error':
        return [
          {
            type: 'call.settled',
            data: {
              callId: part.toolCallId,
              outcome: 'failed',
              error: { message: errorText(part.error) },
            },
          },
        ];
      case 'finish-step': {
        const usage = stepUsage(part.usage);
        return usage ? [{ type: 'usage.recorded', data: { kind: 'model', usage } }] : [];
      }
      // A provider error fails the turn where the stream is read.
      case 'error':
      case 'start':
      case 'start-step':
      case 'finish':
      case 'abort':
      case 'raw':
      case 'ping':
      case 'custom':
      case 'file':
      case 'source':
      case 'reasoning-start':
      case 'reasoning-delta':
      case 'reasoning-end':
      case 'reasoning-file':
      case 'steering-message':
      case 'tool-input-end':
      case 'tool-approval-request':
      case 'tool-approval-response':
      case 'tool-output-denied':
        return [];
    }
  }
}

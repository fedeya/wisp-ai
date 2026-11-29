// @effect-migrated
import { PRESENT_UI_TOOL, replyPresentation } from '@wisp/agent/contract/reply-presentation';
import type { ReplyPresentation } from '@wisp/agent/contract/reply-presentation';
import type { ReferenceCatalog } from '@wisp/agent/contract/rich-reference';
import { Deferred, Duration, Effect, Exit, Option, Result, Schema } from 'effect';
import type { Chat, Message, ReplyPart } from '#/session';
import { carryReplyPreview, hideReplyPreview, showReplyPreview } from './content.ts';
import type { PresentationProgress } from './content.ts';

const MAX_PRESENTATION_PREFIX = 32_768;
/** How long a presentation call waits for the event that requests it. */
const REQUEST_TIMEOUT = Duration.seconds(5);
/** How long a streaming message's preview is kept before it is published again. */
const PREVIEW_INTERVAL_MS = 600;
const MAX_REFERENCES = 64;
const MAX_COMPONENTS = 48;
/** The longest one message's presentation may be as JSON. */
const MAX_PRESENTATION_JSON = 24_000;

const decodePresentation = Schema.decodeUnknownResult(replyPresentation);
/** The nodes of a presentation call's input, as far as it is known. */
const decodeInputNodes = Schema.decodeUnknownOption(
  Schema.Struct({ nodes: Schema.Array(Schema.Unknown) }),
);
const isComparison = Schema.is(Schema.Struct({ kind: Schema.Literal('comparison') }));

/** Why a presentation was not accepted; `message` tells the model what to do instead. */
export class PresentationRejected extends Schema.TaggedError<PresentationRejected>()(
  'PresentationRejected',
  { message: Schema.String },
) {}

const reject = (message: string) => Result.fail(new PresentationRejected({ message }));

/** A presentation call of a turn that has finished; the next turn starts a new projection turn. */
const turnFinished = new PresentationRejected({ message: 'The presentation turn has finished.' });
/** A presentation call whose requesting event did not arrive in time, as a timed-out signal words it. */
const requestTimedOut = new PresentationRejected({
  message: 'The operation was aborted due to timeout',
});

class ReplyStream {
  text = '';
  finished = false;
  feed(chunk: string) {
    if (!this.finished) {
      this.text += chunk;
    }
  }
  finish() {
    this.finished = true;
  }
  view() {
    return { text: this.text, streaming: !this.finished };
  }
}

/** A text part of a reply as the projection builds it; the message gets a copy. */
interface TextPart {
  readonly type: 'text';
  text: string;
}
type Segment = TextPart | { type: 'presentation'; callId: string };
interface Group {
  /** The message as the projection last built it. */
  message: Message;
  /** The message as the chat holds it: `message` once the chat has caught up. */
  shown: Message;
  segments: Segment[];
  lastAt: number;
  signature: string;
  force: boolean;
}
interface Presentation {
  group: Group;
  pending: boolean;
  requested: boolean;
  label?: string;
  accepted?: ReplyPresentation;
  value?: ReplyPresentation;
}
interface Component {
  group: Group;
  node: NonNullable<Message['ui']>[number];
}

/** The next chat, and whether its reply changed visibly. */
export interface Projected {
  readonly chat: Chat;
  readonly changed: boolean;
}

// Project the agent's ordered text/tool events into native message parts. Presentation
// calls occupy a stable position but never become visible tool/activity rows. Each
// method that takes a chat returns the next one, with this projection's messages in it.
export class ReplyProjection {
  sourceRevision = 0;
  presentationProgressRevision = 0;
  noTip = false;
  kinds = new Map<string, string>();
  streams = new Map<string, { reply: ReplyStream; group: Group; part: TextPart }>();
  private groups: Group[] = [];
  private presentations = new Map<string, Presentation>();
  private presentationInputs = new Map<string, string>();
  private components = new Map<string, Component>();
  private roots = new Map<string, string[]>();
  private references: ReferenceCatalog = {};
  private skipCalls = new Set<string>();
  /** Fails with `turnFinished` once the current turn has finished. */
  private turnEnded = Deferred.makeUnsafe<never, PresentationRejected>();
  private started = false;
  /** Presentation calls waiting for the event that requests them, by call ID. */
  private requests = new Map<string, Deferred.Deferred<void>>();

  beginTurn(chat: Chat): Chat {
    // Execution can reach the RPC before the first turn.started event is read.
    // Keep those waiters alive; subsequent turns must invalidate the old ones.
    let next = chat;
    if (this.started) {
      next = this.finish(next);
      this.turnEnded = Deferred.makeUnsafe();
      this.requests.clear();
    }
    this.started = true;
    for (const group of this.groups) {
      showReplyPreview(group.message, { ...group.message });
    }
    this.groups = [];
    this.streams.clear();
    this.kinds.clear();
    this.presentations.clear();
    this.presentationInputs.clear();
    this.components.clear();
    this.roots.clear();
    this.skipCalls.clear();
    this.references = {};
    this.noTip = false;
    return next;
  }

  requestSkipTip(callId: string, automatic: boolean) {
    if (automatic) {
      this.skipCalls.add(callId);
    }
  }

  /** The chat with each of this projection's messages as it last built them. */
  private sync(chat: Chat): Chat {
    const replaced = new Map<Message, Message>();
    for (const group of this.groups) {
      if (group.shown !== group.message) {
        replaced.set(group.shown, group.message);
        group.shown = group.message;
      }
    }
    return replaced.size
      ? { ...chat, messages: chat.messages.map((message) => replaced.get(message) ?? message) }
      : chat;
  }

  /** Builds the group's message anew with `fields`; its preview carries over. */
  private revise(group: Group, fields: Partial<Message>) {
    const message = { ...group.message, ...fields };
    carryReplyPreview(group.message, message);
    group.message = message;
  }

  private group(chat: Chat, id: string): readonly [Group, Chat] {
    this.started = true;
    const current = this.groups.at(-1);
    if (current && chat.messages.at(-1) === current.shown) {
      return [current, chat];
    }
    const message: Message = {
      id,
      role: 'assistant',
      phase: 'reply',
      replyFormat: 'text',
      text: '',
      parts: [],
      ui: [],
      references: { ...this.references },
      streaming: true,
    };
    const group: Group = {
      message,
      shown: message,
      segments: [],
      lastAt: -Infinity,
      signature: '',
      force: false,
    };
    this.groups.push(group);
    hideReplyPreview(message);
    return [group, { ...chat, messages: [...chat.messages, message] }];
  }

  text(chat: Chat, partId: string, value: string | undefined, append: boolean): Chat {
    let next = chat;
    let state = this.streams.get(partId);
    if (!state) {
      const [group, grouped] = this.group(next, 'text-' + partId);
      next = grouped;
      const part: TextPart = { type: 'text', text: '' };
      state = { reply: new ReplyStream(), group, part };
      group.segments.push(part);
      group.lastAt = -Infinity;
      this.streams.set(partId, state);
    }
    if (append) {
      state.reply.feed(value ?? '');
    } else {
      if (value !== undefined) {
        state.reply.text = value;
      }
      state.reply.finish();
    }
    state.part.text = state.reply.text;
    this.update(state.group);
    return this.sync(next);
  }

  presentationInput(chat: Chat, callId: string, delta: string, name: unknown): Projected {
    const unchanged = { chat, changed: false };
    const buffered = this.presentationInputs.get(callId);
    if (name !== PRESENT_UI_TOOL && (name !== undefined || buffered === undefined)) {
      return unchanged;
    }
    const previous = buffered ?? '';
    const existing = this.presentations.get(callId);
    if (
      (existing && (existing.requested || !existing.pending)) ||
      existing?.label === 'Creating comparison' ||
      previous.length >= MAX_PRESENTATION_PREFIX
    ) {
      return unchanged;
    }
    // References can precede nodes and occupy most of the presentation input.
    const prefix = previous + delta.slice(0, MAX_PRESENTATION_PREFIX - previous.length);
    this.presentationInputs.set(callId, prefix);
    if (/"nodes"\s*:\s*\[\s*\{/.test(prefix)) {
      const label = /"kind"\s*:\s*"comparison"/.test(prefix)
        ? 'Creating comparison'
        : 'Creating panel';
      if (label !== existing?.label) {
        const [, next] = this.setPresentation(chat, callId, label);
        return { chat: this.sync(next), changed: true };
      }
    }
    return unchanged;
  }

  requestPresentation(chat: Chat, callId: string, input?: unknown): Chat {
    this.presentationInputs.delete(callId);
    const existing = this.presentations.get(callId);
    if (existing && (existing.requested || !existing.pending)) {
      return chat;
    }
    const nodes = Option.getOrUndefined(decodeInputNodes(input))?.nodes;
    const label =
      nodes && nodes.length
        ? nodes.some(isComparison)
          ? 'Creating comparison'
          : 'Creating panel'
        : input === undefined
          ? existing?.label
          : undefined;
    const [presentation, next] = this.setPresentation(chat, callId, label);
    presentation.requested = true;
    const request = this.requests.get(callId);
    if (request) {
      this.requests.delete(callId);
      Deferred.doneUnsafe(request, Exit.void);
    }
    return this.sync(next);
  }

  private setPresentation(
    chat: Chat,
    callId: string,
    label?: string,
  ): readonly [Presentation, Chat] {
    const existing = this.presentations.get(callId);
    if (existing) {
      if (existing.pending && existing.label !== label) {
        existing.label = label;
        existing.group.force = true;
        if (label) {
          this.presentationProgressRevision++;
        }
      }
      return [existing, chat];
    }
    const [group, next] = this.group(chat, 'presentation-' + callId);
    const presentation = { group, pending: true, requested: false, label };
    this.presentations.set(callId, presentation);
    if (label) {
      group.force = true;
      this.presentationProgressRevision++;
    }
    group.segments.push({ type: 'presentation', callId });
    this.update(group);
    return [presentation, next];
  }

  /**
   * Accepts the presentation a call of this turn sends, once the event that
   * requests it has arrived: within five seconds, and before the turn
   * finishes. The value is reserved, not shown; it is shown when the call
   * settles, so replay and live output agree.
   */
  readonly acceptPresentation = Effect.fn('ReplyProjection.acceptPresentation')(
    { self: this },
    function* (callId: string, input: unknown) {
      const ended = this.turnEnded;
      if (Deferred.isDoneUnsafe(ended)) {
        return yield* Deferred.await(ended);
      }
      if (!this.presentations.get(callId)?.requested) {
        const request = this.requests.get(callId) ?? Deferred.makeUnsafe<void>();
        this.requests.set(callId, request);
        yield* Deferred.await(request).pipe(
          Effect.raceFirst(Deferred.await(ended)),
          Effect.timeoutOrElse({
            duration: REQUEST_TIMEOUT,
            orElse: () => Effect.fail(requestTimedOut),
          }),
        );
        if (Deferred.isDoneUnsafe(ended)) {
          return yield* Deferred.await(ended);
        }
      }
      // Only a new turn clears the presentations, and it finished this one.
      const presentation = this.presentations.get(callId);
      if (!presentation) {
        return yield* turnFinished;
      }
      const existing = presentation.accepted ?? presentation.value;
      if (existing) {
        const value = yield* Effect.fromResult(
          Result.mapError(
            decodePresentation(input),
            ({ message }) => new PresentationRejected({ message }),
          ),
        );
        if (JSON.stringify(existing) !== JSON.stringify(value)) {
          return yield* new PresentationRejected({
            message: 'This presentation call already has a different payload. Use a new call.',
          });
        }
        return existing;
      }
      if (!presentation.pending) {
        return yield* new PresentationRejected({
          message: 'This presentation call has already finished. Use a new call.',
        });
      }
      const value = yield* Effect.fromResult(this.validatePresentation(presentation, input));
      // Reserve before acknowledging, but publish only on call.settled so replay
      // and live output agree, including failed or cancelled tool executions.
      presentation.accepted = value;
      return value;
    },
  );

  /** The presentation `input` decodes to, if this turn's other presentations leave room for it. */
  private validatePresentation(
    presentation: Presentation,
    input: unknown,
  ): Result.Result<ReplyPresentation, PresentationRejected> {
    const decoded = decodePresentation(input);
    if (Result.isFailure(decoded)) {
      return reject(decoded.failure.message);
    }
    const value = decoded.success;
    const staged = [...this.presentations.values()].flatMap((entry) =>
      entry !== presentation && entry.pending && entry.accepted
        ? [{ group: entry.group, value: entry.accepted }]
        : [],
    );
    staged.push({ group: presentation.group, value });
    // A Map, so a key named like an `Object.prototype` member is not found in it.
    const references = new Map(Object.entries(this.references));
    for (const entry of staged) {
      for (const [key, reference] of Object.entries(entry.value.references)) {
        const known = references.get(key);
        if (known && JSON.stringify(known) !== JSON.stringify(reference)) {
          return reject(`Reference "${key}" already identifies something else. Use a new key.`);
        }
        references.set(key, reference);
      }
    }
    if (references.size > MAX_REFERENCES) {
      return reject('The reply cannot contain more than 64 references. Reuse existing keys.');
    }
    const components = new Map(this.components);
    for (const entry of staged) {
      for (const node of entry.value.nodes) {
        const old = components.get(node.id);
        if (old && (old.node.kind !== node.kind || old.node.parent !== node.parent)) {
          return reject(`Component "${node.id}" cannot change kind or parent. Use a new ID.`);
        }
        const group =
          this.components.get(node.id)?.group ??
          (node.parent ? components.get(node.parent)?.group : undefined) ??
          entry.group;
        if (old && old.group !== group) {
          return reject(
            `Component "${node.id}" is pending in another message. Retry after that presentation finishes.`,
          );
        }
        // Reserve the larger version in its owning message, including new
        // children of an existing panel and updates from later tool rounds.
        if (!old || JSON.stringify(node).length > JSON.stringify(old.node).length) {
          components.set(node.id, { group, node });
        }
      }
    }
    for (const group of this.groups) {
      const nodes = [...components.values()]
        .filter((entry) => entry.group === group)
        .map((entry) => entry.node);
      if (nodes.length > MAX_COMPONENTS) {
        return reject('The message cannot contain more than 48 components. Reuse existing IDs.');
      }
      if (
        JSON.stringify({ nodes, references: Object.fromEntries(references) }).length >
        MAX_PRESENTATION_JSON
      ) {
        return reject(
          'The combined presentation is too large. Use less content or fewer references.',
        );
      }
    }
    return Result.succeed(value);
  }

  settlePresentation(chat: Chat, callId: string, output: unknown, success: boolean): Chat {
    this.presentationInputs.delete(callId);
    if (this.skipCalls.delete(callId) && success) {
      this.noTip = true;
    }
    const presentation = this.presentations.get(callId);
    if (!presentation || !presentation.pending) {
      return chat;
    }
    if (success) {
      // Old or malformed history can lack the live RPC acceptance step; such
      // an output is not shown.
      const value = presentation.accepted
        ? Result.succeed(presentation.accepted)
        : this.validatePresentation(presentation, output);
      if (Result.isSuccess(value)) {
        presentation.value = value.success;
        this.references = { ...this.references, ...value.success.references };
      }
    }
    presentation.pending = false;
    presentation.accepted = undefined;
    this.rebuildComponents();
    for (const group of this.groups) {
      group.force = true;
      this.update(group);
    }
    return this.sync(chat);
  }

  private rebuildComponents() {
    // An ID keeps its first successful presentation's owner and inline slot.
    // Reapply values in request order so late settlements cannot undo an update.
    for (const [callId, presentation] of this.presentations) {
      for (const node of presentation.value?.nodes ?? []) {
        let component = this.components.get(node.id);
        if (!component) {
          // A presentation declares a parent before its children.
          const parent = node.parent ? this.components.get(node.parent) : undefined;
          component = { group: parent?.group ?? presentation.group, node };
          this.components.set(node.id, component);
          if (!node.parent) {
            const roots = this.roots.get(callId) ?? [];
            roots.push(node.id);
            this.roots.set(callId, roots);
          }
        }
        component.node = node;
      }
    }
    for (const group of this.groups) {
      const ui = [...this.components.values()].flatMap((component) =>
        component.group === group ? [component.node] : [],
      );
      this.revise(group, { ui });
    }
  }

  private update(group: Group) {
    const parts: ReplyPart[] = [];
    for (const segment of group.segments) {
      if (segment.type === 'text') {
        parts.push({ ...segment });
      } else {
        for (const id of this.roots.get(segment.callId) ?? []) {
          parts.push({ type: 'ui', id });
        }
      }
    }
    // Canonical prose is kept verbatim, including beyond display limits. The
    // display layer bounds text and resolves references without rewriting history.
    // Separate text parts (around a UI block, or two streamed texts) are
    // separate paragraphs: joined bare, a heading or list after the first
    // would run into its last sentence ("15 seconds.### What I'd use").
    this.revise(group, {
      text: parts.reduce((text, part) => {
        if (part.type !== 'text' || !part.text) return text;
        const gap = text && !/\s$/.test(text) && !/^\s/.test(part.text) ? '\n\n' : '';
        return text + gap + part.text;
      }, ''),
      parts,
      references: { ...this.references },
      streaming:
        [...this.streams.values()].some(
          (state) => state.group === group && !state.reply.finished,
        ) ||
        [...this.presentations.values()].some((entry) => entry.group === group && entry.pending),
    });
    this.sourceRevision++;
  }

  get hasContent() {
    return this.groups.some(({ message }) => message.text.trim() || message.ui?.length);
  }

  finish(chat: Chat): Chat {
    this.started = true;
    Deferred.doneUnsafe(this.turnEnded, Exit.fail(turnFinished));
    for (const state of this.streams.values()) {
      state.reply.finish();
    }
    for (const presentation of this.presentations.values()) {
      presentation.pending = false;
      presentation.accepted = undefined;
    }
    this.presentationInputs.clear();
    for (const group of this.groups) {
      this.update(group);
    }
    return this.sync(chat);
  }

  /**
   * Publishes the previews of messages that changed: a streaming message at
   * most every 600 ms of `now`, unless `force`. Says whether any did.
   */
  flush(now = Date.now(), force = false) {
    let changed = false;
    for (const group of this.groups) {
      if (
        !force &&
        !group.force &&
        group.message.streaming &&
        now - group.lastAt < PREVIEW_INTERVAL_MS
      ) {
        continue;
      }
      let progress: PresentationProgress | undefined;
      for (const segment of group.segments) {
        if (segment.type === 'presentation') {
          const presentation = this.presentations.get(segment.callId);
          if (presentation?.pending && presentation.label) {
            progress = { id: segment.callId, label: presentation.label };
          }
        }
      }
      const signature = JSON.stringify([group.message, progress]);
      if (signature === group.signature) {
        continue;
      }
      group.signature = signature;
      group.lastAt = now;
      group.force = false;
      showReplyPreview(group.message, { ...group.message }, progress);
      changed = true;
    }
    return changed;
  }
}

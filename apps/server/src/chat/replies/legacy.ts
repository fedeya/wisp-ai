// @effect-migrated
// Historical NDJSON replies only. New replies use text and presentation tools.
import { Option, Schema } from 'effect';
import { nodeError, UIKey, uiNode } from '@wisp/agent/contract/ui-schema';
import type { UINode } from '@wisp/agent/contract/ui-schema';
import { referenceSchema } from '@wisp/agent/contract/rich-reference';
import type { ReferenceCatalog, RichReference } from '@wisp/agent/contract/rich-reference';
import { conversationTitle } from '../conversation-title.ts';
import type { ReplyPart } from '#/session';

/** The longest text a legacy reply keeps, in UTF-16 code units. */
const MAX_TEXT = 20_000;
/** The longest unfinished line kept between chunks; a longer one is dropped. */
const MAX_LINE = 65_536;
/** The most errors a reply records. */
const MAX_ERRORS = 8;
const MAX_REFERENCES = 64;
const MAX_NODES = 48;
/** The longest the reply's UI may be as JSON. */
const MAX_UI_JSON = 24_000;

const decodeJson = Schema.decodeOption(Schema.fromJsonString(Schema.Unknown));
const decodeJsonString = Schema.decodeOption(Schema.fromJsonString(Schema.String));
const decodeType = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.Literals(['text_delta', 'reference', 'conversation_title', 'no_tip', 'ui_node']),
  }),
);
const decodeTextDelta = Schema.decodeUnknownOption(
  Schema.Struct({ text: Schema.String.check(Schema.isMaxLength(MAX_TEXT)) }),
);
const decodeReferenceKey = Schema.decodeUnknownOption(Schema.Struct({ key: UIKey }));
const decodeReference = Schema.decodeUnknownOption(referenceSchema);
const decodeTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.Unknown }));
const decodeNode = Schema.decodeUnknownOption(Schema.Struct({ node: uiNode }));

/** What reading one line did: applied an event, or rejected it with `error`. */
type LineOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'rejected'; readonly error: 'Unknown reply event' | 'Invalid reply event' };

const applied: LineOutcome = { kind: 'applied' };
const unknownEvent: LineOutcome = { kind: 'rejected', error: 'Unknown reply event' };
const invalidEvent: LineOutcome = { kind: 'rejected', error: 'Invalid reply event' };

/**
 * The first complete JSON object at the start of `line`, ignoring what follows
 * its closing brace. Never interprets prose, code fences or a partial object.
 */
function leadingObject(line: string): Option.Option<string> {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith('{')) {
    return Option.none();
  }
  let depth = 0;
  let quoted = false;
  let escaped = false;
  // By UTF-16 code unit: every character it looks for is one.
  for (let index = 0; index < trimmed.length; index++) {
    const char = trimmed.charAt(index);
    if (quoted) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        quoted = false;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === '{') {
      depth++;
    } else if (char === '}' && --depth === 0) {
      return Option.some(trimmed.slice(0, index + 1));
    }
  }
  return Option.none();
}

/**
 * Reads a reply saved as NDJSON events by earlier versions: text deltas,
 * references, a conversation title, the no-tip marker and UI nodes. Feed it
 * chunks, then finish it; a malformed event is skipped and recorded in
 * `errors`, never shown.
 */
export class LegacyReplyStream {
  /** Why events were skipped, up to eight. */
  readonly errors: string[] = [];
  readonly ui: UINode[] = [];
  /** Whether the reply asked not to show a tip. */
  noTip = false;
  /** Whether the text is the raw reply, recovered because it held no events. */
  recoveredPlainText = false;
  title: string | undefined;
  private buffer = '';
  private text = '';
  private rawText = '';
  private parts: ReplyPart[] = [];
  private readonly references = new Map<string, RichReference>();
  private finished = false;
  private records = 0;

  private error(reason: string) {
    if (this.errors.length < MAX_ERRORS) {
      this.errors.push(reason);
    }
  }

  private line(raw: string) {
    if (!raw.trim()) {
      return;
    }
    const outcome = Option.match(decodeJson(raw), {
      onSome: (data) => this.event(data),
      onNone: () =>
        // Preserve a complete typed event if generation adds junk after its closing brace.
        Option.match(Option.flatMap(leadingObject(raw), decodeJson), {
          onSome: (data) => {
            this.error('Ignored trailing data after reply event');
            return this.event(data);
          },
          onNone: () => invalidEvent,
        }),
    });
    if (outcome.kind === 'rejected') {
      this.error(outcome.error);
    }
  }

  private event(data: unknown): LineOutcome {
    // Reading the type of `null` failed as an invalid event, not an unknown one.
    if (data === null) {
      return invalidEvent;
    }
    const type = decodeType(data);
    if (Option.isNone(type)) {
      return unknownEvent;
    }
    switch (type.value.type) {
      case 'text_delta':
        return Option.match(decodeTextDelta(data), {
          onSome: ({ text }) => this.textDelta(text),
          onNone: () => unknownEvent,
        });
      case 'reference':
        return this.reference(data);
      case 'conversation_title':
        return Option.match(
          Option.flatMap(decodeTitle(data), ({ title }) =>
            Option.fromUndefinedOr(conversationTitle(title)),
          ),
          {
            onSome: (title) => {
              this.title = title;
              this.records++;
              return applied;
            },
            onNone: () => invalidEvent,
          },
        );
      case 'no_tip':
        this.noTip = true;
        this.records++;
        return applied;
      case 'ui_node':
        return Option.match(decodeNode(data), {
          onSome: ({ node }) => this.node(node),
          onNone: () => invalidEvent,
        });
    }
  }

  private textDelta(text: string): LineOutcome {
    const delta = text.slice(0, MAX_TEXT - this.text.length);
    this.text += delta;
    const last = this.parts.at(-1);
    if (last?.type === 'text') {
      this.parts[this.parts.length - 1] = { type: 'text', text: last.text + delta };
    } else if (delta) {
      this.parts.push({ type: 'text', text: delta });
    }
    this.records++;
    return applied;
  }

  private reference(data: unknown): LineOutcome {
    const decoded = Option.all([decodeReferenceKey(data), decodeReference(data)]);
    if (Option.isNone(decoded)) {
      return invalidEvent;
    }
    const [{ key }, reference] = decoded.value;
    const existing = this.references.get(key);
    if (this.references.size >= MAX_REFERENCES && !existing) {
      return invalidEvent;
    }
    // A key keeps its first meaning.
    if (existing && JSON.stringify(existing) !== JSON.stringify(reference)) {
      return invalidEvent;
    }
    this.references.set(key, reference);
    this.records++;
    return applied;
  }

  private node(node: UINode): LineOutcome {
    const index = this.ui.findIndex((n) => n.id === node.id);
    if (index < 0 && this.ui.length >= MAX_NODES) {
      return invalidEvent;
    }
    // `index` is -1 for a new node, which finds no existing node.
    const existing = this.ui[index];
    if (existing && (existing.kind !== node.kind || existing.parent !== node.parent)) {
      return invalidEvent;
    }
    if (nodeError(node, this.ui)) {
      return invalidEvent;
    }
    const proposed =
      index < 0 ? [...this.ui, node] : this.ui.map((old, i) => (i === index ? node : old));
    if (JSON.stringify(proposed).length > MAX_UI_JSON) {
      return invalidEvent;
    }
    if (index < 0) {
      this.ui.push(node);
      if (!node.parent) {
        this.parts.push({ type: 'ui', id: node.id });
      }
    } else {
      this.ui[index] = node;
    }
    this.records++;
    return applied;
  }

  feed(chunk: string) {
    if (this.finished) {
      return;
    }
    this.rawText += chunk.slice(0, MAX_TEXT - this.rawText.length);
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      this.line(this.buffer.slice(0, newline));
      this.buffer = this.buffer.slice(newline + 1);
    }
    if (this.buffer.length > MAX_LINE) {
      this.buffer = '';
      this.error('Reply event too large');
    }
  }

  finish() {
    if (!this.finished) {
      this.line(this.buffer);
      this.buffer = '';
      // Recover final assistant prose without replaying a turn or interpreting
      // invented links. Malformed protocol/JSON stays hidden; reasoning is never fed here.
      if (
        !this.records &&
        this.rawText.trim() &&
        !/(?:^|\n)\s*(?:[[{]|```(?:json|jsonl|ndjson)\b|"(?:type|text|node|key)"\s*:)/i.test(
          this.rawText,
        ) &&
        !/"type"\s*:/.test(this.rawText)
      ) {
        this.text = this.rawText.replace(/[\uD800-\uDBFF]$/, '');
        this.parts = [{ type: 'text', text: this.text }];
        this.recoveredPlainText = true;
      }
      this.finished = true;
    }
  }

  private pendingText() {
    // Preview only a recognized text event, never raw JSON or reference metadata.
    const prefix = this.buffer.match(/^\s*\{\s*"type"\s*:\s*"text_delta"\s*,\s*"text"\s*:\s*"/);
    if (!prefix) {
      return '';
    }
    const raw = this.buffer.slice(prefix[0].length);
    let end = 0;
    while (end < raw.length) {
      const char = raw[end];
      if (char === undefined) {
        // Unreachable: `end < raw.length` holds inside the loop.
        break;
      }
      if (char === '"') {
        break;
      }
      if (char === '\\') {
        const escape = raw[end + 1];
        if (!escape) {
          break;
        }
        if (escape === 'u') {
          if (!/^[\da-f]{4}$/i.test(raw.slice(end + 2, end + 6))) {
            break;
          }
          end += 6;
        } else if (String.raw`"\/bfnrt`.includes(escape)) {
          end += 2;
        } else {
          return '';
        }
      } else {
        if (char.charCodeAt(0) < 32) {
          return '';
        }
        end++;
      }
    }
    return Option.match(decodeJsonString('"' + raw.slice(0, end) + '"'), {
      onSome: (decoded) => (/[\uD800-\uDBFF]$/.test(decoded) ? decoded.slice(0, -1) : decoded),
      onNone: () => '',
    });
  }

  view() {
    const pending = this.pendingText().slice(0, MAX_TEXT - this.text.length);
    const parts = this.parts.map((part) => ({ ...part }));
    if (pending) {
      const last = parts.at(-1);
      if (last?.type === 'text') {
        last.text += pending;
      } else {
        parts.push({ type: 'text', text: pending });
      }
    }
    const references: ReferenceCatalog = Object.fromEntries(this.references);
    // Markdown and reference tokens stay source text. The addon owns syntax and
    // resolves declared, missing and still-streaming references for presentation.
    return {
      text: this.text + pending,
      parts,
      references,
      ui: this.ui.map((node) => ({ ...node })),
      streaming: !this.finished,
    };
  }
}

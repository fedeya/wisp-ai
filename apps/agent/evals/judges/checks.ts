// Checks for failure modes found by reviewing real Wisp chats (error discovery,
// 2026-11-23). Each one answers one objective question about a turn, so it runs
// in code instead of an LLM judge.
import { Option, Schema } from 'effect';
import { createJudge, toolCalls } from 'vitest-evals';
import type { HarnessRun } from 'vitest-evals';
import type { WispInput } from '../runtime/harness.ts';

export interface ToolCall {
  name: string;
  input: unknown;
  output?: unknown;
}

/** What a check sees of one agent turn. */
export interface TurnView {
  reply: string;
  toolCalls: ToolCall[];
}

/** The view of an eval run that the checks read. */
export function turnView(run: HarnessRun<{ reply: string }>): TurnView {
  return {
    reply: run.output.reply,
    toolCalls: toolCalls(run).map((call) => ({
      name: call.name,
      input: call.arguments,
      output: call.status === 'ok' ? call.result : undefined,
    })),
  };
}

/**
 * Broken formatting: a heading, bold lead or list item glued to the previous
 * sentence, as in "15 seconds.### What I'd use" or "rinde.- **Compraría:**".
 */
export function gluedFormatting(reply: string): string[] {
  const patterns = [/[^\n#]#{2,6} \S/g, /[.!?:]- \*\*/g, /[.!?]\*\*[A-ZÁÉÍÓÚÑ¿¡]/g];
  return patterns.flatMap((pattern) => reply.match(pattern) ?? []);
}

// Sentences or table rows that name an item without turning it down, so
// "Skip Azure Silk Hood, you can't get it" does not count as recommending it.
const TURNED_DOWN =
  /\b(skip|avoid|don['’]?t|do not|can['’]?t|cannot|won['’]?t|unavailable|out of reach|not available|without|needs? Tailoring|requires? Tailoring)\b/i;
// In "Buy A instead of B" only B is turned down, so only the part before the
// comparison can recommend an item.
const PREFERRED_TO = /\b(?:instead of|rather than|in place of)\b/i;
export function recommendedByName(reply: string, names: RegExp): string[] {
  return reply.split(/\n|(?<=[.!?])\s+/).filter((sentence) => {
    const [kept = ''] = sentence.split(PREFERRED_TO);
    return names.test(kept) && !TURNED_DOWN.test(kept);
  });
}

const optional = Schema.optional;
const Reference = Schema.Struct({
  kind: optional(Schema.String),
  id: optional(Schema.Number),
  label: optional(Schema.String),
});
type Reference = typeof Reference.Type;

// The fields of a present_ui node (contract/ui-schema.ts) that the addon
// displays. Hidden fields, such as a button's ask prompt or node IDs, are not
// part of the answer, and decoding leaves them out.
const PanelNode = Schema.Struct({
  kind: optional(
    Schema.Literals([
      'column',
      'row',
      'card',
      'table',
      'comparison',
      'text',
      'stat',
      'reference',
      'button',
      'toggle',
      'select',
      'slider',
      'progress',
      'divider',
    ]),
  ),
  title: optional(Schema.String),
  text: optional(Schema.String),
  label: optional(Schema.String),
  value: optional(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  detail: optional(Schema.String),
  reference: optional(Schema.String),
  winnerLabel: optional(Schema.String),
  columns: optional(Schema.Array(Schema.Struct({ label: optional(Schema.String) }))),
  rows: optional(Schema.Array(Schema.Array(Schema.String))),
  items: optional(
    Schema.Array(
      Schema.Struct({ label: optional(Schema.String), detail: optional(Schema.String) }),
    ),
  ),
  options: optional(
    Schema.Array(Schema.Struct({ value: optional(Schema.String), label: optional(Schema.String) })),
  ),
});
type PanelNode = typeof PanelNode.Type;

// What the checks read of a present_ui call; a call that does not decode
// shows nothing.
const decodePanel = Schema.decodeUnknownOption(
  Schema.Struct({
    nodes: optional(Schema.Array(PanelNode)),
    references: optional(Schema.Record(Schema.String, Reference)),
  }),
);
function panels(turn: TurnView) {
  return turn.toolCalls
    .filter((call) => call.name === 'wisp__present_ui')
    .flatMap((call) => Option.toArray(decodePanel(call.input)));
}

// The references the turn registered with present_ui, by key. A later
// panel's reference replaces an earlier one with the same key.
function references(turn: TurnView): Record<string, Reference> {
  return Object.fromEntries(
    panels(turn).flatMap((panel) => Object.entries(panel.references ?? {})),
  );
}

function displayed(node: PanelNode, refs: Record<string, Reference>): string[] {
  const texts = [node.title];
  switch (node.kind) {
    case 'text':
      texts.push(node.text);
      break;
    case 'table':
      // A table row stays one line, so a cell that turns an item down still
      // applies to the item named in another cell.
      texts.push(
        (node.columns ?? []).map((column) => column.label).join(' | '),
        ...(node.rows ?? []).map((row) => row.join(' | ')),
      );
      break;
    case 'comparison':
      // Each item stays one line, like a table row, so a detail that turns
      // the item down still applies to its label.
      texts.push(
        ...(node.items ?? []).map((item) => [item.label, item.detail].filter(Boolean).join(' | ')),
        node.winnerLabel,
      );
      break;
    case 'stat':
      texts.push([node.label, String(node.value ?? ''), node.detail].filter(Boolean).join(' | '));
      break;
    case 'reference':
      texts.push(node.reference ? refs[node.reference]?.label : undefined);
      break;
    case 'select':
      texts.push(node.label, node.options?.find((option) => option.value === node.value)?.label);
      break;
    case 'button':
    case 'toggle':
    case 'slider':
    case 'progress':
      texts.push(node.label);
      break;
    case 'column':
    case 'row':
    case 'card':
    case 'divider':
    case undefined:
      // A container or a divider shows only its title.
      break;
  }
  return texts.filter((text): text is string => Boolean(text));
}

/**
 * What the player reads: the reply, then each displayed text of its present_ui
 * panels on its own line (a table row as one line), with [[ref:key]] links and
 * reference cards shown by their labels, so sentence checks such as
 * recommendedByName see a linked item together with the words around it.
 */
export function visibleText(turn: TurnView): string {
  const refs = references(turn);
  // Only the panel is shown; the reference catalog is not text.
  const texts = [
    turn.reply,
    ...panels(turn).flatMap((panel) =>
      (panel.nodes ?? []).flatMap((node) => displayed(node, refs)),
    ),
  ];
  return texts
    .join('\n')
    .replaceAll(/\[\[ref:([^\]]+)\]\]/g, (link, key: string) => refs[key]?.label ?? link);
}

const escape = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/**
 * Item IDs the player is pointed to: linked or shown items whose label appears
 * in visible text that does not turn them down.
 */
export function recommendedItemIds(turn: TurnView): number[] {
  const text = visibleText(turn);
  return Object.values(references(turn)).flatMap(({ kind, id, label }) =>
    kind === 'item' &&
    id !== undefined &&
    label &&
    recommendedByName(text, new RegExp(escape(label), 'i')).length > 0
      ? [id]
      : [],
  );
}

/** A scorer every case lists: headings and list items start on their own lines. */
export const keepsFormatting = () =>
  createJudge<WispInput, { reply: string }>(
    'keeps headings and lists on their own lines',
    ({ output: { reply } }) => ({ score: Number(gluedFormatting(reply).length === 0) }),
  );

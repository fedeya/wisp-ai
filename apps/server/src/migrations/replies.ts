// @effect-migrated
// Offline migration only. The live renderer accepts structured references exclusively.
import { linkedReferences } from '#/chat';
import type { Chat } from '#/session';
import { Option, Schema } from 'effect';
import { referenceSchema, type RichReference } from '@wisp/agent/contract/rich-reference';

const decodeReference = Schema.decodeUnknownOption(referenceSchema);

// Preserve the legacy migration's interpretation; live replies transport source
// text and leave Markdown context and reference presentation to the addon.
function outsideCode(text: string, transform: (text: string) => string): string {
  let result = '',
    cursor = 0;
  for (const match of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*(?:`|$)/g)) {
    result += transform(text.slice(cursor, match.index)) + match[0];
    cursor = match.index + match[0].length;
  }
  return result + transform(text.slice(cursor));
}

/** The chats with their legacy replies converted, and how many replies and references were. */
export function migrateReplies(chats: readonly Chat[]) {
  let messages = 0,
    references = 0;
  const migrated = chats.map((chat): Chat => {
    const aliases = new Map<string, RichReference | null>();
    const converted = chat.messages.map((message) => {
      if (message.role === 'user') {
        for (const linked of linkedReferences(message.text)) {
          if (linked.kind === 'map') {
            continue;
          }
          const bare = { kind: linked.kind, id: linked.id, label: linked.name };
          const payload = linked.nativeLink?.match(/\|H([^|]+)/)?.[1];
          // zod read an undefined payload as a missing one, which Schema rejects.
          const parsed = decodeReference(payload === undefined ? bare : { ...bare, payload });
          const clean = Option.isSome(parsed) ? parsed : decodeReference(bare);
          if (Option.isNone(clean)) {
            continue;
          }
          const ref = clean.value;
          const previous = aliases.get(ref.label);
          aliases.set(
            ref.label,
            previous === undefined || JSON.stringify(previous) === JSON.stringify(ref) ? ref : null,
          );
        }
      }
      if (message.role !== 'assistant' || message.references !== undefined) {
        return message;
      }
      const catalog: Record<string, RichReference> = {};
      const add = (candidate: unknown, fallback: string) => {
        const parsed = decodeReference(candidate);
        if (Option.isNone(parsed)) {
          return fallback;
        }
        const existing = Object.keys(catalog).find(
          (key) => JSON.stringify(catalog[key]) === JSON.stringify(parsed.value),
        );
        const key = existing || 'ref' + (Object.keys(catalog).length + 1);
        catalog[key] = parsed.value;
        return '[[ref:' + key + ']]';
      };
      const text = outsideCode(message.text, (prose) => {
        prose = prose.replace(
          /(?:\|c[\da-f]{8})?\|H(item|spell|quest):(\d+)([^|]*)\|h\[?([^|]*?)\]?\|h(?:\|r)?/gi,
          (raw: string, kind: string, id: string, suffix: string, label: string) =>
            add({ kind, id: Number(id), label, payload: kind + ':' + id + suffix }, raw),
        );
        prose = prose.replace(
          /\[([^\]]+)\]\((item|spell|quest):(\d+)\)/g,
          (raw: string, label: string, kind: string, id: string) =>
            add({ kind, label, id: Number(id) }, raw),
        );
        prose = prose.replace(
          /\[([^\]]+)\]\(map:(\d+)(?::([\d.]+):([\d.]+))?\)/g,
          (raw: string, label: string, mapId: string, x?: string, y?: string) =>
            add(
              {
                kind: 'map',
                label,
                mapId: Number(mapId),
                ...(x === undefined ? {} : { x: Number(x), y: Number(y) }),
              },
              raw,
            ),
        );
        prose = prose.replace(
          /\[([^\]]+)\]\(macro:([\da-f]+)\)/gi,
          (raw: string, label: string, hex: string) =>
            add({ kind: 'macro', label, name: Buffer.from(hex, 'hex').toString('utf8') }, raw),
        );
        prose = prose.replace(
          /(?:\|c[\da-f]{8})?\|Hworldmap:(\d+):(\d+):(\d+)[^|]*\|h([^|]*)\|h(?:\|r)?/gi,
          (raw: string, mapId: string, x: string, y: string, label: string) =>
            add(
              {
                kind: 'map',
                mapId: Number(mapId),
                x: Number(x) / 100,
                y: Number(y) / 100,
                label: label.replace(/[[\]]/g, ''),
              },
              raw,
            ),
        );
        for (const [name, ref] of [...aliases].sort((a, b) => b[0].length - a[0].length)) {
          if (!ref) {
            continue;
          }
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          prose = prose.replace(
            new RegExp('(?<![\\p{L}\\p{N}_])' + escaped + '(?![\\p{L}\\p{N}_])', 'gu'),
            () => add(ref, name),
          );
        }
        return prose;
      });
      messages++;
      references += Object.keys(catalog).length;
      return { ...message, text, references: catalog, streaming: false };
    });
    return { ...chat, messages: converted, historyVersion: 3 };
  });
  return { chats: migrated, messages, references };
}

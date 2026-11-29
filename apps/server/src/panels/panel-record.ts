// @effect-migrated
import { Effect, Schema } from 'effect';
import { panelContent } from '@wisp/agent/contract/panels';
import type { Panel } from '@wisp/agent/contract/panels';
import { CorruptRecord } from '@wisp/db/corrupt-record';
import type { panels } from '@wisp/db/schema';

export type PanelRow = typeof panels.$inferSelect;

/** Fields a newer Wisp may have saved; they are kept as they are. */
const extensions = Schema.Record(Schema.String, Schema.Unknown);
const decodeFields = Schema.decodeEffect(Schema.fromJsonString(extensions));

/** The panel itself, checked as a save checks it: its size limit counts the content alone. */
const decodeContent = Schema.decodeUnknownEffect(panelContent);
/** What the repository stores with a panel: its character, when it changed and its former key. */
const decodeStorage = Schema.decodeUnknownEffect(
  Schema.Struct({
    characterKey: Schema.String,
    updatedAt: Schema.Finite,
    formerKey: Schema.optionalKey(Schema.String),
  }),
);

/** A saved panel, checked against the panel schema; a damaged row fails with `CorruptRecord`. */
export const decodePanel = ({ sortIndex: _sortIndex, content, ...row }: PanelRow) =>
  Effect.gen(function* () {
    const fields = yield* decodeFields(content);
    const saved = { ...fields, ...row };
    const panel: Panel = {
      ...fields,
      ...(yield* decodeContent(saved)),
      ...(yield* decodeStorage(saved)),
    };
    return panel;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new CorruptRecord({ table: 'panels', key: `${row.characterKey}/${row.id}`, cause }),
    ),
  );

export function encodePanel(
  { characterKey, id, title, updatedAt, ...content }: Panel,
  sortIndex: number,
): PanelRow {
  return {
    characterKey,
    id,
    title,
    updatedAt,
    sortIndex,
    content: JSON.stringify(content),
  };
}

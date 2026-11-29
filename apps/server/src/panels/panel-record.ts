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

/** A saved panel: its content, its character and when it changed. */
const savedPanel = Schema.StructWithRest(
  // The panel's own checks hold with these fields added.
  panelContent.mapFields(
    (fields) => ({
      ...fields,
      characterKey: Schema.String,
      updatedAt: Schema.Finite,
      formerKey: Schema.optionalKey(Schema.String),
    }),
    { unsafePreserveChecks: true },
  ),
  [extensions],
);
const decodeSavedPanel = Schema.decodeUnknownEffect(savedPanel);

/** A saved panel, checked against the panel schema; a damaged row fails with `CorruptRecord`. */
export const decodePanel = ({ sortIndex: _sortIndex, content, ...row }: PanelRow) =>
  decodeFields(content).pipe(
    Effect.flatMap((fields): Effect.Effect<Panel, Schema.SchemaError> =>
      decodeSavedPanel({ ...fields, ...row }),
    ),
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

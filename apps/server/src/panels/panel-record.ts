import type { Panel } from '@wisp/agent/contract/panels';
import type { panels } from '@wisp/db/schema';

export type PanelRow = typeof panels.$inferSelect;

/** A saved panel as it was written; rows are not checked against the panel schema. */
export function decodePanel({ sortIndex: _sortIndex, content, ...row }: PanelRow): Panel {
  return { ...JSON.parse(content), ...row };
}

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

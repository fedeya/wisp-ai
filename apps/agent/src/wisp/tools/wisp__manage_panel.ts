// @effect-migrated
import { Effect } from 'effect';
import { defineTool, effectToolInput, hostDeadline, hostToolError } from '@wisp/agent/tool';
import { enabledTool } from '@wisp/agent/enabled-tool';
import * as Panels from '../../contract/panels.ts';
export default enabledTool(
  'manage_panel',
  defineTool({
    deferred: true,
    description:
      'List, read, save/update or remove persistent native panels for the current character. Save only when the user asks for a persistent tracker/panel. Reuse its ID when editing; first get the panel to preserve existing content. Uses the same generic UI components as replies. Optional stat/progress data bindings update locally without LLM calls: item_count (bags only, verified itemId), money (copper), level, quest_completed (verified questId). target is a goal/required quantity; bindings do not infer unknown IDs or recipes. Panels survive chats/reloads, can be moved/minimized/hidden and restored in Settings. No executable code.',
    inputSchema: effectToolInput(Panels.panelInput, { layout: 'zod' }),
    label: { start: () => 'Managing panels', complete: () => 'Managed panels' },
    execute: (input, ctx) =>
      Effect.flatMap(Panels.Service, (panels) => panels.manage(ctx.session.id, input)).pipe(
        hostDeadline(35_000),
        Effect.mapError(hostToolError),
      ),
  }),
);

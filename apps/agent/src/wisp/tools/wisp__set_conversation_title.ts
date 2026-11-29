// @effect-migrated
import { Effect, Schema } from 'effect';
import {
  defineTool,
  effectToolInput,
  hostDeadline,
  hostToolError,
  enabledTool,
} from '@wisp/agent/tool';
import * as ConversationTitle from '../../contract/conversation-title.ts';
import { Described } from '../../contract/tool-inputs.ts';
export default enabledTool(
  'set_conversation_title',
  defineTool({
    description: 'Renames the conversation at the user’s request.',
    inputSchema: effectToolInput(
      Schema.Struct({
        title: Described(Schema.String, 'A short title in the user’s language.').check(
          Schema.isMinLength(1),
          Schema.isMaxLength(60),
        ),
      }),
      { layout: 'zod' },
    ),
    label: { start: () => 'Naming conversation' },
    execute: ({ title }, ctx) =>
      Effect.flatMap(ConversationTitle.Service, (conversation) =>
        conversation.rename(ctx.session.id, title),
      ).pipe(hostDeadline('The chat', 5000), Effect.mapError(hostToolError)),
  }),
);

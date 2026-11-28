// @effect-migrated
import { Schema } from 'effect';
import { providerId } from '@wisp/protocol/providers';

/** Names the agent session on model requests, so the bridge can tell which turn a failure belongs to. */
export const MODEL_SESSION_HEADER = 'x-wisp-session';
export const selectedModel = Schema.Struct({
  model: Schema.String.check(Schema.isMinLength(1)),
  effort: Schema.String.check(Schema.isMinLength(1)),
  contextWindow: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  connectionId: Schema.optional(Schema.String.check(Schema.isUUID())),
  provider: Schema.optional(providerId),
  modelId: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  webSearchAvailable: Schema.optional(Schema.Boolean),
});
export type SelectedModel = typeof selectedModel.Type;

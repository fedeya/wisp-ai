// @effect-migrated
import { Context, Schema } from 'effect';
import type { Effect } from 'effect';
import { providerId } from '@wisp/protocol/providers';
import type { HostError } from '../execution/engine-errors.ts';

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

/**
 * The origin of the model routes the agent's AI SDK providers call. The host
 * answers them without a network hop; it is never resolved.
 */
export const MODEL_ORIGIN = 'http://wisp-model.invalid';

/** A request an AI SDK provider sent to a model route, for the host to send on with its credentials. */
export interface ModelRequest {
  /**
   * The route below `MODEL_ORIGIN`, with its query: `/model/responses` for the
   * ChatGPT subscription, `/model/connections/<id>/...` for a connection.
   */
  readonly path: string;
  /** The provider's headers, with the session in `MODEL_SESSION_HEADER` and no API key. */
  readonly headers: Headers;
  readonly body: string;
}

/** The models of the host's chats, and their providers with the host's credentials. */
export class ModelHost extends Context.Service<
  ModelHost,
  {
    /** The model the session's working chat runs on, as its settings choose it. */
    readonly selected: (session: string) => Effect.Effect<SelectedModel, HostError>;
    /**
     * Sends a model request on, and answers the provider's response as it
     * streams. A failure before the response says why in its cause's message.
     */
    readonly send: (request: ModelRequest) => Effect.Effect<Response, HostError>;
  }
>()('@wisp/agent/ModelHost') {}

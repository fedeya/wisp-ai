// @effect-migrated
import { Effect } from 'effect';
import { SessionState } from '#/session';
import { Settings } from '#/settings';
import { resolveDefaultModel } from './chat-model.ts';

/**
 * The model new chats and chats without model settings run on, read when it
 * runs: it follows the providers the player connected, not one vendor's model.
 */
export const defaultModel = Effect.gen(function* () {
  const { model } = yield* (yield* Settings).get;
  const { modelCatalog } = yield* (yield* SessionState).get;
  return resolveDefaultModel(model, modelCatalog);
});

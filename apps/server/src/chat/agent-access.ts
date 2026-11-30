// @effect-migrated
import { Effect, Layer } from 'effect';
import * as ConversationTitle from '@wisp/agent/contract/conversation-title';
import { CapabilitySettings } from '#/capabilities';
import {
  agentCall,
  agentChat,
  finishing,
  requireEnabled,
  SessionState,
  ToolCallRefused,
  withinLimit,
} from '#/session';
import { conversationTitle } from './conversation-title.ts';

/**
 * The agent's conversation titles, for the working chat of the session that
 * asks. A rename finishes even when the turn stops waiting for it.
 */
export const make = Effect.fnUntraced(function* () {
  const session = yield* SessionState;
  const capabilities = yield* CapabilitySettings;
  const scope = yield* Effect.scope;

  const rename = Effect.fnUntraced(function* (agentSession: string, requested: string) {
    yield* withinLimit({ agentSession, title: requested });
    const chat = yield* agentChat(session, agentSession);
    yield* requireEnabled(
      yield* capabilities.enabled('tool:set_conversation_title'),
      'Conversation titles are disabled in Settings',
    );
    const title = conversationTitle(requested);
    if (!title) {
      return yield* new ToolCallRefused({ message: 'A conversation title is required' });
    }
    yield* session.updateChat(chat.id, (chat) => ({ ...chat, title, titleGenerated: true }));
    return { title };
  });

  return ConversationTitle.Service.of({
    rename: Effect.fn('ConversationTitle.rename')(function* (agentSession, title) {
      return yield* agentCall(rename(agentSession, title).pipe(finishing(scope)));
    }),
  });
});

/** The agent's conversation titles, as `make` serves them. */
export const layer = Layer.effect(ConversationTitle.Service, make());

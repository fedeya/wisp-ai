import type * as Agent from '@wisp/agent/engine';
import { withConversationHistory } from '#/chat';
import type { Chat } from '#/session';
import { resetContextUsage } from '@wisp/agent/contract/context-usage';

export type AgentEngine = Pick<ReturnType<typeof Agent.make>, 'newSessionId' | 'send' | 'end'>;

/**
 * The chat on its agent session, or on a new one when it has none (new,
 * carried over from an older version, or reset after the provider rejected a
 * request); a new session starts measuring the context again.
 */
export function withAgentSession(
  engine: Pick<AgentEngine, 'newSessionId'>,
  chat: Chat,
): Chat & { readonly agentSession: string } {
  const { agentSession } = chat;
  if (agentSession) {
    return { ...chat, agentSession };
  }
  // The agent's reset edits the usage it is given, so it gets a copy.
  const reading = chat.usage ? { usage: { ...chat.usage } } : {};
  resetContextUsage(reading);
  return { ...chat, ...reading, agentSession: engine.newSessionId() };
}

/**
 * Starts a turn on the agent session `session` of the chat. The turn carries
 * the recent visible conversation; the engine logs it only when the session
 * has no log yet.
 */
export function sendChatTurn(
  engine: AgentEngine,
  chat: Chat,
  session: string,
  input: Agent.TurnInput,
  signal: AbortSignal,
) {
  return engine.send(session, withConversationHistory(input, chat.messages), signal, chat.id);
}

/** Forgets a session's model history; failures only leave unused rows behind. */
export function endSession(engine: Pick<AgentEngine, 'end'>, session: string | undefined) {
  if (session) {
    void engine.end(session).catch(() => {});
  }
}

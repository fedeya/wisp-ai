// @effect-migrated
import { Effect } from 'effect';
import * as Panels from '@wisp/agent/contract/panels';
import { CapabilitySettings } from '#/capabilities';
import { SessionState } from '#/session';
import {
  agentCall,
  agentChat,
  finishing,
  requireEnabled,
  ToolCallRefused,
  withinLimit,
} from '#/turns';
import { PanelRepository } from './repo.ts';

interface Dependencies {
  /** Tells the addon snapshot that the character's panels may have changed. */
  readonly invalidate: Effect.Effect<void>;
}

/**
 * The agent's panels, for the working chat of the session that asks. A change
 * the agent asked for finishes even when the turn stops waiting for it.
 */
export const make = Effect.fnUntraced(function* (deps: Dependencies) {
  const session = yield* SessionState;
  const capabilities = yield* CapabilitySettings;
  const repository = yield* PanelRepository;
  const scope = yield* Effect.scope;

  const manage = Effect.fnUntraced(function* (agentSession: string, input: Panels.PanelInput) {
    yield* withinLimit({ agentSession, input });
    const chat = yield* agentChat(session, agentSession, {
      mutates: input.operation === 'save' || input.operation === 'remove',
    });
    yield* requireEnabled(
      yield* capabilities.enabled('tool:manage_panel'),
      'Persistent panels are disabled',
    );
    const character = chat.characterKey;
    if (!character) {
      return yield* new ToolCallRefused({ message: 'A fresh character identity is required' });
    }
    const panels =
      input.operation === 'save' || input.operation === 'remove'
        ? yield* repository.mutate(character, input)
        : yield* repository.list(character);
    yield* deps.invalidate;
    return input.operation === 'get'
      ? { panel: panels.find((p) => p.id === input.id) || null }
      : input.operation === 'list'
        ? {
            panels: panels.map((p) => ({
              id: p.id,
              title: p.title,
              bindings: p.bindings,
              updatedAt: p.updatedAt,
            })),
          }
        : { panels };
  });

  return Panels.Service.of({
    manage: Effect.fn('Panels.manage')(function* (agentSession, input) {
      return yield* agentCall(manage(agentSession, input).pipe(finishing(scope)));
    }),
  });
});

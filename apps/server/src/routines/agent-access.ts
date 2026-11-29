// @effect-migrated
import { Effect, Layer } from 'effect';
import * as Routines from '@wisp/agent/contract/routines';
import { routineEvents } from '@wisp/protocol/routines';
import type { RoutineInput } from '@wisp/protocol/routines';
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
import { RoutineRepository } from './repo.ts';

const reads = new Set<RoutineInput['operation']>(['catalog', 'list', 'get']);
const changes = new Set<RoutineInput['operation']>(['save', 'pause', 'resume', 'remove']);

/**
 * The agent's routines, for the working chat of the session that asks. A
 * change the agent asked for finishes even when the turn stops waiting for it.
 */
export const make = Effect.fnUntraced(function* () {
  const session = yield* SessionState;
  const capabilities = yield* CapabilitySettings;
  const repository = yield* RoutineRepository;
  const scope = yield* Effect.scope;

  const manage = Effect.fnUntraced(function* (agentSession: string, input: RoutineInput) {
    yield* withinLimit({ agentSession, input });
    const chat = yield* agentChat(session, agentSession, { mutates: !reads.has(input.operation) });
    yield* requireEnabled(
      yield* capabilities.enabled('tool:manage_routine'),
      'Routines are disabled',
    );
    const characterKey = chat.characterKey;
    if (!characterKey) {
      return yield* new ToolCallRefused({ message: 'A fresh character identity is required' });
    }
    const routines = changes.has(input.operation)
      ? yield* repository.mutate(characterKey, input, chat.id)
      : yield* repository.list(characterKey);
    return input.operation === 'catalog'
      ? {
          events: routineEvents,
          interval: { minimumSeconds: 60, onlineOnly: true },
          filters: ['eq', 'ne', 'gte', 'lte', 'contains', 'multiple_of'],
          semantics:
            'Triggers OR; filters AND; events coalesce during combat/busy/cooldown. No arbitrary code.',
        }
      : input.operation === 'get'
        ? {
            routine: routines.find((r) => r.id === input.id) || null,
            runs: yield* repository.history({ characterKey, routineId: input.id, limit: 20 }),
          }
        : { routines };
  });

  return Routines.Service.of({
    manage: Effect.fn('Routines.manage')(function* (agentSession, input) {
      return yield* agentCall(manage(agentSession, input).pipe(finishing(scope)));
    }),
  });
});

/** The agent's routines, as `make` serves them. */
export const layer = Layer.effect(Routines.Service, make());

// @effect-migrated
import { Effect, Layer } from 'effect';
import * as Simulation from '@wisp/agent/contract/simulation';
import { CapabilitySettings } from '#/capabilities';
import {
  agentCall,
  agentChat,
  requireEnabled,
  SessionState,
  ToolCallRefused,
  withinLimit,
} from '#/session';
import { characterIdentity } from '#/chat';
import { SimulationCharacter } from './api.ts';
import { Simulator } from './simulator.ts';

interface Dependencies {
  /** Reads the live character a simulation runs on, for the chat `chat`. */
  readonly readCharacter: (chat: string) => Effect.Effect<unknown, unknown>;
}

/**
 * The agent's DPS simulations, for the working chat of the session that asks.
 * A request that reads the live character needs the live connection; a
 * hypothetical, native or catalog request does not.
 */
export const make = Effect.fnUntraced(function* (deps: Dependencies) {
  const session = yield* SessionState;
  const capabilities = yield* CapabilitySettings;
  const simulator = yield* Simulator;

  const simulate = Effect.fnUntraced(function* (
    agentSession: string,
    input: Simulation.SimulationOptions,
  ) {
    yield* withinLimit({ ...input, agentSession }, 1024 * 1024);
    const needsLiveState = Simulation.simulationNeedsLiveState(input);
    const chat = yield* agentChat(session, agentSession, { detached: !needsLiveState });
    yield* requireEnabled(
      !chat.proactive && (yield* capabilities.enabled('tool:simulate_dps')),
      'DPS simulation is disabled or not allowed for automatic suggestions.',
    );
    const snapshot = needsLiveState ? yield* deps.readCharacter(chat.id) : undefined;
    if (
      needsLiveState &&
      (chat.owner !== (yield* session.get).activeTransport ||
        (chat.characterKey && characterIdentity(snapshot) !== chat.characterKey))
    ) {
      return yield* new ToolCallRefused({
        message: 'The character changed. Request a new simulation.',
      });
    }
    // Interrupting the run, as stopping the turn does, stops the CLI.
    return yield* simulator.run(snapshot, input);
  });

  return Simulation.Service.of({
    simulate: Effect.fn('Simulation.simulate')(function* (agentSession, input) {
      return yield* agentCall(simulate(agentSession, input));
    }),
  });
});

/** The agent's simulations, on the character `SimulationCharacter` reads. */
export const layer = Layer.effect(
  Simulation.Service,
  Effect.gen(function* () {
    const character = yield* SimulationCharacter;
    return yield* make({
      readCharacter: (chat) => character.read(chat).pipe(Effect.mapError((error) => error.cause)),
    });
  }),
);

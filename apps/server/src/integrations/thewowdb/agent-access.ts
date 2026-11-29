// @effect-migrated
import { Effect, Layer } from 'effect';
import * as Database from '@wisp/agent/contract/database';
import { CapabilitySettings } from '#/capabilities';
import { agentCall, agentChat, requireEnabled, SessionState, withinLimit } from '#/session';
import { TheWoWDB } from './index.ts';

/** The agent's TheWoWDB lookups, for the working chat of the session that asks. */
export const make = Effect.fnUntraced(function* () {
  const session = yield* SessionState;
  const capabilities = yield* CapabilitySettings;
  const database = yield* TheWoWDB;

  const query = Effect.fnUntraced(function* (
    agentSession: string,
    request: Database.DatabaseRequest,
  ) {
    yield* withinLimit({ ...request, agentSession });
    yield* agentChat(session, agentSession);
    const tool = request.operation === 'search' ? 'search_database' : 'get_database_entity';
    yield* requireEnabled(
      yield* capabilities.enabled('tool:' + tool),
      'This knowledge source is disabled in Settings',
    );
    // Interrupting the lookup, as stopping the turn does, cancels its request.
    return yield* database.query(request);
  });

  return Database.Service.of({
    query: Effect.fn('Database.query')(function* (agentSession, request) {
      return yield* agentCall(query(agentSession, request));
    }),
  });
});

/** The agent's game database lookups, as `make` serves them. */
export const layer = Layer.effect(Database.Service, make());

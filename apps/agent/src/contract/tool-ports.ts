// @effect-migrated
import { Context, Effect, Layer } from 'effect';
import type { HostError } from '../execution/engine-errors.ts';
import * as ConversationTitle from './conversation-title.ts';
import * as Database from './database.ts';
import * as Panels from './panels.ts';
import * as ReplyPresentation from './reply-presentation.ts';
import * as Routines from './routines.ts';
import * as Simulation from './simulation.ts';
import * as WebSearch from './web-search.ts';

/** The ports the agent's authored tools call besides the game: the host provides each. */
export type ToolPorts =
  | ConversationTitle.Service
  | Database.Service
  | Panels.Service
  | ReplyPresentation.Service
  | Routines.Service
  | Simulation.Service
  | WebSearch.Service;

/** A tool port by name, for a host that has to say which one it cannot answer. */
export type ToolPort =
  | 'title'
  | 'database'
  | 'panels'
  | 'present'
  | 'routines'
  | 'simulate'
  | 'webSearch';

/**
 * The tool ports of a host that offers none of them, such as the evals: every
 * call fails with what `refuse` gives for its port.
 */
export const unavailable = (refuse: (port: ToolPort) => HostError): Layer.Layer<ToolPorts> => {
  const fail = (port: ToolPort) => () => Effect.fail(refuse(port));
  return Layer.succeedContext(
    Context.make(
      ConversationTitle.Service,
      ConversationTitle.Service.of({ rename: fail('title') }),
    ).pipe(
      Context.add(Database.Service, Database.Service.of({ query: fail('database') })),
      Context.add(Panels.Service, Panels.Service.of({ manage: fail('panels') })),
      Context.add(
        ReplyPresentation.Service,
        ReplyPresentation.Service.of({ present: fail('present') }),
      ),
      Context.add(Routines.Service, Routines.Service.of({ manage: fail('routines') })),
      Context.add(Simulation.Service, Simulation.Service.of({ simulate: fail('simulate') })),
      Context.add(WebSearch.Service, WebSearch.Service.of({ search: fail('webSearch') })),
    ),
  );
};

// @effect-migrated
import { Context, Effect, Layer } from 'effect';
import { localMemory, memorySlots } from '../wisp/agent-memory.ts';
import { toolOffered } from '../tools/enabled-tool.ts';
import { EngineConfig } from '../contract/engine-config.ts';
import * as Capabilities from '../config/capabilities.ts';
import * as Game from '../contract/game.ts';
import * as Memory from '../contract/memory.ts';
import * as ConversationTitle from '../contract/conversation-title.ts';
import * as Panels from '../contract/panels.ts';
import * as ReplyPresentation from '../contract/reply-presentation.ts';
import * as Routines from '../contract/routines.ts';
import * as Simulation from '../contract/simulation.ts';
import * as WebSearch from '../contract/web-search.ts';
import type { HostError } from '../contract/errors.ts';
import { Mcp } from '../integrations/mcp/tools.ts';
import * as TheWoWDB from '../integrations/thewowdb/thewowdb.ts';
import * as WebFetch from '../integrations/web/web-fetch.ts';
import { hostToolError } from '../tools/tool.ts';
import type { ToolServices, TurnTool } from '../tools/tool.ts';
import { authoredTools } from '../wisp/tool-registry.ts';
import { authored, stubbed } from './turn-tools.ts';
import type { DeferredTool } from './turn-tools.ts';

/** What a turn may use, and the saved memory it recalls. */
export interface TurnTools {
  /** Tools listed to the model. */
  direct: Record<string, TurnTool>;
  /** Tools reached through `tool_search` and `tool_call`. */
  deferred: DeferredTool[];
  /** The saved memory of the slots in scope, or empty. */
  memory: string;
}

/**
 * The tools of a session's turn: authored tools whose capability is on, with
 * the services they use bound; memory slots in scope; and MCP tools.
 */
export class TurnToolbox extends Context.Service<
  TurnToolbox,
  { readonly tools: (session: string) => Effect.Effect<TurnTools, HostError> }
>()('@wisp/agent/TurnToolbox') {
  static readonly layer = Layer.effect(
    TurnToolbox,
    Effect.gen(function* () {
      const { stub } = yield* EngineConfig;
      const settings = yield* Capabilities.Service;
      const mcp = yield* Mcp;
      const memoryAccess = yield* Memory.Service;
      const services: Context.Context<ToolServices> = Context.make(
        Game.Service,
        yield* Game.Service,
      ).pipe(
        Context.add(WebFetch.Service, yield* WebFetch.Service),
        Context.add(ConversationTitle.Service, yield* ConversationTitle.Service),
        Context.add(TheWoWDB.Service, yield* TheWoWDB.Service),
        Context.add(Panels.Service, yield* Panels.Service),
        Context.add(ReplyPresentation.Service, yield* ReplyPresentation.Service),
        Context.add(Routines.Service, yield* Routines.Service),
        Context.add(Simulation.Service, yield* Simulation.Service),
        Context.add(WebSearch.Service, yield* WebSearch.Service),
      );

      const tools = Effect.fn('TurnToolbox.tools')(function* (session: string) {
        const capabilities = yield* settings.read;
        const direct: Record<string, TurnTool> = {};
        const deferred: DeferredTool[] = [];
        const memory: string[] = [];
        for (const [name, tool] of Object.entries(authoredTools)) {
          if (!toolOffered(tool, capabilities)) continue;
          const bound: TurnTool = {
            ...tool,
            execute: (input, ctx) => tool.execute(input, ctx).pipe(Effect.provideContext(services)),
          };
          if (tool.deferred) deferred.push(authored(name, bound, stub));
          else direct[name] = bound;
        }
        for (const slot of memorySlots) {
          const slotMemory = localMemory(slot, memoryAccess);
          if (!(yield* slotMemory.scope(session, capabilities))) continue;
          Object.assign(direct, slotMemory.tools());
          const recalled = yield* slotMemory.recall(session);
          if (recalled) memory.push(recalled);
        }
        for (const tool of yield* mcp.tools(session, capabilities)) {
          deferred.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            run: (input) => {
              const fixture = stub?.(tool.name, input);
              return fixture
                ? stubbed(fixture)
                : tool.call(input).pipe(Effect.mapError(hostToolError));
            },
          });
        }
        return { direct, deferred, memory: memory.join('\n\n') };
      });

      return TurnToolbox.of({ tools });
    }),
  );
}

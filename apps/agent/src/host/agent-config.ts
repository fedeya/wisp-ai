// @effect-migrated
import { Context, Effect, Layer, Option } from 'effect';
import * as Environment from './environment.ts';

/**
 * The agent's settings from the environment its process starts with, read
 * once.
 */
export class AgentConfig extends Context.Service<
  AgentConfig,
  {
    /**
     * `WISP_AGENT_CONTENT`: the authored instructions and skills, which the
     * packaged engine ships as assets next to its entry point. Unset in a
     * source checkout, where `readContent` reads the source tree's folder.
     */
    readonly contentRoot: string | undefined;
    /** `WOW_CAPABILITIES_FILE`: the capability settings when the host names no file. */
    readonly capabilitiesFile: string | undefined;
    /**
     * `WISP_ENGINE_EXECUTABLE` is set: the agent runs in the packaged engine,
     * which ships its own Node runtime and npm for MCP servers.
     */
    readonly packagedEngine: boolean;
  }
>()('@wisp/agent/AgentConfig') {}

/** Reads the settings from the current `ConfigProvider` (the environment by default). */
export const layer = Layer.effect(
  AgentConfig,
  Effect.gen(function* () {
    const contentRoot = yield* Environment.variable('WISP_AGENT_CONTENT');
    const capabilitiesFile = yield* Environment.variable('WOW_CAPABILITIES_FILE');
    const engineExecutable = yield* Environment.variable('WISP_ENGINE_EXECUTABLE');
    return AgentConfig.of({
      contentRoot: Option.getOrUndefined(contentRoot),
      capabilitiesFile: Option.getOrUndefined(capabilitiesFile),
      packagedEngine: Option.isSome(engineExecutable),
    });
  }),
);

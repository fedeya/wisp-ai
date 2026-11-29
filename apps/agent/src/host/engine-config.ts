// @effect-migrated
import { Context } from 'effect';
import type { ToolStub } from '../tools/turn-tools.ts';

/** What the engine needs from its host besides the ports. */
export interface EngineHost {
  /** Evals answer tools from fixtures: a stub result replaces the tool's own. */
  readonly stub?: ToolStub;
}

export class EngineConfig extends Context.Service<EngineConfig, EngineHost>()(
  '@wisp/agent/EngineConfig',
) {}

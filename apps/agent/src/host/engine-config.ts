// @effect-migrated allow=throwStatements: `throw` is the eval fixtures' name for a failed call
import { Context } from 'effect';

export type ToolStubOutcome = { response: unknown } | { throw: { message: string } };
/** Evals answer tools from fixtures: a stub result replaces the tool's own. */
export type ToolStub = (tool: string, input: unknown) => ToolStubOutcome | undefined;

/** What the engine needs from its host besides the ports. */
export interface EngineHost {
  /** Evals answer tools from fixtures: a stub result replaces the tool's own. */
  readonly stub?: ToolStub;
}

export class EngineConfig extends Context.Service<EngineConfig, EngineHost>()(
  '@wisp/agent/EngineConfig',
) {}

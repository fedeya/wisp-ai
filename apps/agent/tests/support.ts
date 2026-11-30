import { assert } from '@effect/vitest';
import { Effect } from 'effect';
import type { Schema } from 'effect';
import type { Tool, ToolContext } from '../src/tools/tool.ts';

export {
  anyOf,
  arrayContaining,
  objectContaining,
  stringMatching,
} from '../evals/judges/matchers.ts';

/** The value, failing the test when it is missing; narrows what `!` would only assert. */
export function defined<T>(value: T | null | undefined, message = 'Expected a value'): T {
  assert(value !== null && value !== undefined, message);
  return value;
}

/** The first of the items, failing the test when there are none. */
export function first<T>(items: readonly T[] | null | undefined): T {
  return defined(items?.[0], 'Expected a first item');
}

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The value at `path` in parsed JSON, or `undefined` when any step of the path is missing. */
export function at(
  value: Schema.Json | undefined,
  ...path: readonly string[]
): Schema.Json | undefined {
  let current = value;
  for (const key of path) {
    current = isJsonObject(current) ? current[key] : undefined;
  }
  return current;
}

/** The number at `path` in parsed JSON, failing the test when it is not one. */
export function numberAt(value: Schema.Json | undefined, ...path: readonly string[]): number {
  const found = at(value, ...path);
  assert(typeof found === 'number', `Expected a number at ${path.join('.')}`);
  return found;
}

/** Runs `tool` as `tool_call` does: its input decoded, then executed. */
export const runTool = <R>(tool: Tool<R>, input: unknown, ctx: ToolContext) =>
  tool.use((definition) =>
    definition.inputSchema
      .decode(input)
      .pipe(Effect.flatMap((decoded) => definition.execute(decoded, ctx))),
  );

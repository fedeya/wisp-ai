// @effect-migrated allow=effectPromises: reads the AI SDK's JSON Schema, which may be a PromiseLike
import { expect, it } from '@effect/vitest';
import { asSchema } from 'ai';
import { Effect } from 'effect';
import { defineTool } from '../src/tools/tool.ts';
import type { Tool, TurnTool } from '../src/tools/tool.ts';
import { authored, assembleTools } from '../src/execution/turn-tools.ts';
import { authoredTools } from '../src/wisp/tool-registry.ts';

/**
 * The JSON Schema the model receives for an authored tool: the AI SDK's for a
 * direct tool, and what `tool_search` returns for a deferred one.
 */
const modelInputSchema = Effect.fnUntraced(function* (
  name: string,
  authoredTool: Tool,
): Effect.fn.Return<unknown, unknown, never> {
  // Only the schema is read; the tool never runs.
  const tool: TurnTool = authoredTool.use((definition) =>
    defineTool({ ...definition, execute: () => Effect.die(new Error('Not run')) }),
  );
  if (tool.deferred) return authored(name, tool).inputSchema;
  const { tools } = yield* assembleTools({
    session: 'session',
    signal: yield* Effect.scoped(Effect.abortSignal),
    direct: { [name]: tool },
    deferred: [],
    skills: [],
  });
  const schema = tools[name]?.inputSchema;
  if (!schema) return yield* Effect.die(new Error('Missing SDK tool schema for ' + name));
  const json: unknown = yield* Effect.tryPromise(() =>
    Promise.resolve(asSchema(schema).jsonSchema),
  );
  return json;
});

// Every authored tool. The model sees Effect's own JSON Schema for each, so a
// change here changes what the model reads: update the snapshot deliberately.
for (const [name, tool] of Object.entries(authoredTools)) {
  it.effect(`the model sees the same ${name} input schema`, () =>
    Effect.gen(function* () {
      // Serialized, so the snapshot also keeps the key order the model reads.
      expect(JSON.stringify(yield* modelInputSchema(name, tool), null, 2)).toMatchSnapshot();
    }),
  );
}

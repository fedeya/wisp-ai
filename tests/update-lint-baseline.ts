// Records today's warn-level lint counts as the new baseline:
// `pnpm --filter @wisp/tests lint:baseline`, which builds the workspaces first.
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, Schema } from 'effect';
import { Command } from 'effect/cli';
import {
  countWarnings,
  lintWarnings,
  unbuiltWorkspaces,
  writeLintBaseline,
} from './lint-baseline.ts';

class UnbuiltWorkspaces extends Schema.TaggedError<UnbuiltWorkspaces>()('UnbuiltWorkspaces', {
  message: Schema.String,
}) {}

const baseline = Command.make('lint:baseline', {}, () =>
  Effect.gen(function* () {
    const unbuilt = yield* unbuiltWorkspaces();
    if (unbuilt.length > 0) {
      return yield* new UnbuiltWorkspaces({
        message: `Build ${unbuilt.join(', ')} first: the type-aware rules read their dist`,
      });
    }
    return yield* writeLintBaseline(countWarnings(yield* lintWarnings()));
  }),
).pipe(Command.withDescription("Record today's warn-level lint counts as the new baseline"));

baseline.pipe(
  Command.run({ version: '1.0.0' }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);

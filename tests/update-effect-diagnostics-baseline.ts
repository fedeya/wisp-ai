// Records today's Effect language service warning and suggestion counts as the
// new baseline: `pnpm --filter @wisp/tests effect-diagnostics:baseline`, which
// builds the workspaces first.
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, Schema } from 'effect';
import { Command } from 'effect/cli';
import {
  baselineOf,
  effectDiagnostics,
  writeEffectDiagnosticsBaseline,
} from './effect-diagnostics.ts';
import { unbuiltWorkspaces } from './lint-baseline.ts';

class UnbuiltWorkspaces extends Schema.TaggedError<UnbuiltWorkspaces>()('UnbuiltWorkspaces', {
  message: Schema.String,
}) {}

const baseline = Command.make('effect-diagnostics:baseline', {}, () =>
  Effect.gen(function* () {
    const unbuilt = yield* unbuiltWorkspaces();
    if (unbuilt.length > 0) {
      return yield* new UnbuiltWorkspaces({
        message: `Build ${unbuilt.join(', ')} first: the typecheck reads their dist`,
      });
    }
    return yield* writeEffectDiagnosticsBaseline(baselineOf(yield* effectDiagnostics()));
  }),
).pipe(
  Command.withDescription(
    "Record today's Effect language service warning and suggestion counts as the new baseline",
  ),
);

baseline.pipe(
  Command.run({ version: '1.0.0' }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);

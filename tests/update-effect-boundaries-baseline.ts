// Records today's Effect boundaries counts as the new baseline:
// `pnpm --filter @wisp/tests effect-boundaries:baseline`.
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect } from 'effect';
import { Command } from 'effect/cli';
import { scoreboard, writeBaseline } from './effect-boundaries.ts';

const baseline = Command.make('effect-boundaries:baseline', {}, () =>
  Effect.flatMap(scoreboard(), writeBaseline),
).pipe(Command.withDescription("Record today's Effect boundaries counts as the new baseline"));

baseline.pipe(
  Command.run({ version: '1.0.0' }),
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);

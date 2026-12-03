import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { Console, Effect } from 'effect';
import { compare } from './effect-boundaries.ts';
import {
  countWarnings,
  describeRise,
  lintWarnings,
  readLintBaseline,
  unbuiltWorkspaces,
} from './lint-baseline.ts';

// Without the test services, so the note about drops goes to the real console.
layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  // Only rises fail, as with the Effect boundaries scoreboard: PRs that fix
  // findings leave the baseline alone, and it is lowered after they merge.
  // oxlint runs once over everything `pnpm lint` checks, with type
  // information, which takes a few seconds.
  it.effect(
    'no workspace adds lint warnings',
    () =>
      Effect.gen(function* () {
        expect(
          yield* unbuiltWorkspaces(),
          'The lint counts need the workspaces built; run `pnpm exec turbo run test --filter=@wisp/tests`',
        ).toEqual([]);
        const warnings = yield* lintWarnings();
        const { rises, drops } = compare(yield* readLintBaseline, countWarnings(warnings));
        expect(
          rises,
          `New code must not add findings of a rule that still warns; fix them. These counts rose, and the new findings are among those listed:\n${rises.map((rise) => describeRise(rise, warnings)).join('\n')}`,
        ).toEqual([]);
        if (drops.length > 0) {
          yield* Console.log(
            `Lint warnings are below the baseline; lower it after merging with \`pnpm --filter @wisp/tests lint:baseline\`, and make a rule an error once it has none:\n${drops.map(({ workspace, pattern, baseline, current }) => `  ${workspace} ${pattern}: ${baseline} -> ${current}`).join('\n')}`,
          );
        }
      }),
    60_000,
  );
});

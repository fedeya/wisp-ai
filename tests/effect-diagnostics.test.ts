import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import { Console, Effect } from 'effect';
import {
  baselineOf,
  countedSeverities,
  describeRise,
  effectDiagnostics,
  parseDiagnostics,
  readEffectDiagnosticsBaseline,
  typecheckProjects,
} from './effect-diagnostics.ts';
import { compare } from './effect-boundaries.ts';
import { unbuiltWorkspaces } from './lint-baseline.ts';

// Without the test services, so the note about drops goes to the real console.
layer(NodeServices.layer, { excludeTestServices: true })((it) => {
  it.effect('reads the diagnostics from the typecheck output', () =>
    Effect.sync(() => {
      const output = [
        "src/game-requests.ts(74,35): warning TS377023: Global 'Error' loses type safety. effect(globalErrorInEffectFailure)",
        'src/wire/mailbox.ts(7,54): suggestion TS377141: Add a brand. effect(schemaClassMissingBrand)',
        '../apps/server/src/chat/replies/projection.ts(26,62): suggestion TS377141: Add a brand. effect(schemaClassMissingBrand)',
        "src/wire/protocol.ts(3,28): error TS2307: Cannot find module '@wisp/protocol/addon-helpers'.",
        '',
      ].join('\r\n');
      expect(parseDiagnostics('packages/wow-bridge', output)).toEqual([
        {
          workspace: 'packages/wow-bridge',
          file: 'packages/wow-bridge/src/game-requests.ts',
          line: 74,
          severity: 'warning',
          rule: 'globalErrorInEffectFailure',
        },
        {
          workspace: 'packages/wow-bridge',
          file: 'packages/wow-bridge/src/wire/mailbox.ts',
          line: 7,
          severity: 'suggestion',
          rule: 'schemaClassMissingBrand',
        },
      ]);
      expect(parseDiagnostics('.', output)[0]?.file).toBe('src/game-requests.ts');
      // Suggestions are read but not ratcheted.
      expect(baselineOf(parseDiagnostics('packages/wow-bridge', output))).toEqual({
        warning: { 'packages/wow-bridge': { globalErrorInEffectFailure: 1 } },
      });
    }),
  );

  it.effect('checks the workspaces that `pnpm typecheck` checks with the language service', () =>
    Effect.gen(function* () {
      const projects = yield* typecheckProjects();
      const workspaces = projects.map(({ workspace }) => workspace);
      expect(workspaces).toEqual(
        expect.arrayContaining(['apps/server', 'packages/db', 'tests', '.']),
      );
      // The website runs plain `tsc`.
      expect(workspaces).not.toContain('apps/web');
      expect(projects.find(({ workspace }) => workspace === 'apps/desktop')?.args).toEqual([
        '--noEmit',
        '-p',
        'src/tsconfig.json',
      ]);
    }),
  );

  // Only rises fail, as with the lint ratchet: PRs that fix diagnostics leave
  // the baseline alone, and it is lowered after they merge. It typechecks every
  // workspace, which takes some ten seconds.
  it.effect(
    'no workspace adds Effect language service warnings',
    () =>
      Effect.gen(function* () {
        expect(
          yield* unbuiltWorkspaces(),
          'The typecheck needs the workspaces built; run `pnpm exec turbo run test --filter=@wisp/tests`',
        ).toEqual([]);
        const diagnostics = yield* effectDiagnostics();
        const baseline = yield* readEffectDiagnosticsBaseline();
        const current = baselineOf(diagnostics);
        for (const severity of countedSeverities) {
          const { rises, drops } = compare(baseline[severity], current[severity]);
          expect(
            rises,
            `New code must not add Effect language service ${severity}s; fix them, or, when it is intended, disable the rule for that line with \`// @effect-diagnostics-next-line <rule>:off\` and say why. These counts rose, and the new ones are among those listed:\n${rises.map((rise) => describeRise(rise, severity, diagnostics)).join('\n')}`,
          ).toEqual([]);
          if (drops.length > 0) {
            yield* Console.log(
              `Effect language service ${severity}s are below the baseline; lower it after merging with \`pnpm --filter @wisp/tests effect-diagnostics:baseline\`:\n${drops.map(({ workspace, pattern, baseline: before, current: now }) => `  ${workspace} effect(${pattern}): ${before} -> ${now}`).join('\n')}`,
            );
          }
        }
      }),
    120_000,
  );
});

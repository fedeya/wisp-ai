import { Effect, FileSystem, Order, Path, Schema } from 'effect';
import {
  fromHere,
  lintDiagnostics,
  readScoreboard,
  repositoryRoot,
  workspaces,
  writeScoreboard,
} from './effect-boundaries.ts';
import type { Change, LintDiagnostic, Scoreboard } from './effect-boundaries.ts';

/**
 * Lint ratchet: how many findings each warn-level oxlint rule has in each
 * workspace. A rule warns until its findings are fixed and it becomes an
 * error, so its counts may drop below the checked-in baseline but not rise.
 */

const baselineFile = fromHere('./lint-baseline.json');

/** The paths `pnpm lint` checks. */
const lintedPaths = ['apps', 'packages', 'scripts', 'tests', 'addon/tests', 'vitest.config.ts'];

/** The scoreboard's workspaces, then the ones it doesn't score. */
const lintWorkspaces = [
  ...workspaces.map(({ workspace }) => workspace),
  'apps/web',
  'addon',
  'tests',
];

/** The workspace a file belongs to; `.` for files at the repository root. */
export const workspaceOf = (file: string) =>
  lintWorkspaces.find((workspace) => file.startsWith(`${workspace}/`)) ?? '.';

/** Every warning oxlint reports in the paths `pnpm lint` checks. */
export const lintWarnings = Effect.fnUntraced(function* () {
  const diagnostics = yield* lintDiagnostics(lintedPaths);
  return diagnostics.filter(({ severity }) => severity === 'warning');
});

/** Warning counts by workspace and rule, in workspace order and then by rule. */
export const countWarnings = (warnings: readonly LintDiagnostic[]): Scoreboard => {
  const counts = new Map<string, Map<string, number>>();
  for (const { file, rule } of warnings) {
    const workspace = workspaceOf(file);
    const rules = counts.get(workspace) ?? new Map<string, number>();
    rules.set(rule, (rules.get(rule) ?? 0) + 1);
    counts.set(workspace, rules);
  }
  return Object.fromEntries(
    [...lintWorkspaces, '.'].flatMap((workspace) => {
      const rules = counts.get(workspace);
      return rules
        ? [[workspace, Object.fromEntries([...rules].sort(([a], [b]) => Order.String(a, b)))]]
        : [];
    }),
  );
};

/** A rise and every finding of its rule in its workspace; the new ones are among them. */
export const describeRise = (
  { workspace, pattern, baseline, current }: Change,
  warnings: readonly LintDiagnostic[],
) => {
  const lines = new Map<string, number[]>();
  for (const { file, rule, line } of warnings) {
    if (rule === pattern && workspaceOf(file) === workspace) {
      lines.set(file, [...(lines.get(file) ?? []), line]);
    }
  }
  return [
    `  ${workspace} ${pattern}: ${baseline} -> ${current}`,
    ...Array.from(lines, ([file, at]) => `    ${file}: ${at.join(', ')}`),
  ].join('\n');
};

export const readLintBaseline = Effect.flatMap(baselineFile, readScoreboard);

export const writeLintBaseline = Effect.fnUntraced(function* (board: Scoreboard) {
  return yield* writeScoreboard(yield* baselineFile, board);
});

const PackageJson = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, files: Schema.optionalKey(Schema.Array(Schema.String)) }),
);

/**
 * Workspaces that publish their types from `dist` but have no `dist`. The
 * type-aware rules can't resolve imports from them and report far more, so
 * the counts only compare with the workspaces built, as turbo builds them
 * before `@wisp/tests` runs. A stale `dist` isn't detected.
 */
export const unbuiltWorkspaces = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repositoryRoot;
  const unbuilt: string[] = [];
  for (const group of ['apps', 'packages']) {
    for (const entry of yield* fs.readDirectory(path.join(root, group))) {
      const folder = path.join(root, group, entry);
      const manifest = path.join(folder, 'package.json');
      if (yield* fs.exists(manifest)) {
        const { name, files = [] } = yield* Schema.decodeEffect(PackageJson)(
          yield* fs.readFileString(manifest),
        );
        if (files.includes('dist') && !(yield* fs.exists(path.join(folder, 'dist')))) {
          unbuilt.push(name);
        }
      }
    }
  }
  return unbuilt;
});

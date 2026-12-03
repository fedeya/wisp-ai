import { Effect, FileSystem, Order, Path, Schema } from 'effect';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { fromHere, repositoryRoot, ScoreboardSchema } from './effect-boundaries.ts';
import type { Change, Scoreboard } from './effect-boundaries.ts';

/**
 * Effect language service ratchet: how many warnings each workspace's
 * typecheck reports for each diagnostic. Errors fail `pnpm typecheck`; a
 * warning only prints, so its count may drop below the checked-in baseline but
 * not rise. Suggestions are read but not ratcheted: a rule like
 * `schemaClassMissingBrand` fires on every new tagged error, which the
 * migration adds on purpose.
 */

const baselineFile = fromHere('./effect-diagnostics-baseline.json');

/** The severities the parser reads from `tsc`'s output. */
export const severities = ['warning', 'suggestion'] as const;
export type Severity = (typeof severities)[number];

/**
 * The severities that are ratcheted, each with its own section of the
 * baseline. Add `suggestion` here and to `Baseline` to count them too.
 */
export const countedSeverities = ['warning'] as const;
export type CountedSeverity = (typeof countedSeverities)[number];

export type EffectDiagnostic = {
  /** The workspace whose typecheck reported it; `.` for the repository root. */
  readonly workspace: string;
  /** Relative to the repository root, with `/` separators. */
  readonly file: string;
  readonly line: number;
  readonly severity: Severity;
  /** As the language service names it, like `unstableApiUsage`. */
  readonly rule: string;
};

/** A workspace's typecheck: the arguments its script gives `effect-tsgo tsc`. */
export type TypecheckProject = {
  readonly workspace: string;
  readonly args: readonly string[];
};

const PackageScripts = Schema.fromJsonString(
  Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
);
const typecheckScript = /^effect-tsgo tsc((?: \S+)*)$/;

/**
 * The workspaces whose typecheck script runs `effect-tsgo tsc`, with its
 * arguments, so the counts cover exactly what `pnpm typecheck` checks. The
 * repository root's is `typecheck:root`. `apps/web` runs plain `tsc`, without
 * the language service.
 */
export const typecheckProjects = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repositoryRoot;
  const nested = yield* Effect.forEach(['apps', 'packages'], (group) =>
    Effect.map(fs.readDirectory(path.join(root, group)), (entries) =>
      entries.map((entry) => `${group}/${entry}`),
    ),
  );
  const projects: TypecheckProject[] = [];
  for (const workspace of [...nested.flat().sort(Order.String), 'scripts', 'tests', '.']) {
    const manifest = path.join(root, workspace, 'package.json');
    if (yield* fs.exists(manifest)) {
      const { scripts = {} } = yield* Schema.decodeEffect(PackageScripts)(
        yield* fs.readFileString(manifest),
      );
      const command = scripts[workspace === '.' ? 'typecheck:root' : 'typecheck'];
      const match = command === undefined ? null : typecheckScript.exec(command);
      if (match) {
        projects.push({ workspace, args: (match[1] ?? '').split(' ').filter(Boolean) });
      }
    }
  }
  return projects;
});

// Like `src/game-requests.ts(74,35): warning TS377023: Global 'Error' loses … effect(globalErrorInEffectFailure)`.
const diagnosticLine = /^(.+)\((\d+),\d+\): (warning|suggestion) TS\d+: .* effect\(([A-Za-z]+)\)$/;
const isSeverity = Schema.is(Schema.Literals(severities));

/**
 * The warnings and suggestions in `tsc`'s plain output, which has one per
 * line. It skips files outside the workspace, such as the sources of another
 * workspace that `tests` imports: their own typecheck counts them, and `tsc`
 * reports only some of them, which differ from run to run.
 */
export const parseDiagnostics = (workspace: string, output: string): readonly EffectDiagnostic[] =>
  output.split(/\r?\n/).flatMap((text): EffectDiagnostic[] => {
    const [, file = '', line = '', severity = '', rule = ''] = diagnosticLine.exec(text) ?? [];
    return isSeverity(severity) && !file.startsWith('../')
      ? [
          {
            workspace,
            file: workspace === '.' ? file : `${workspace}/${file}`,
            line: Number(line),
            severity,
            rule,
          },
        ]
      : [];
  });

/**
 * Typechecks every workspace with the Effect language service, as `pnpm
 * typecheck` does, and returns the warnings and suggestions it reports, in
 * workspace order. The native compiler takes a few seconds per workspace, run
 * side by side. Errors aren't read here: `pnpm typecheck` fails on them.
 */
export const effectDiagnostics = Effect.fnUntraced(function* () {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* repositoryRoot;
  const tsgo = path.join(root, 'node_modules', '@effect', 'tsgo', 'dist', 'effect-tsgo.cjs');
  const projects = yield* typecheckProjects();
  const reports = yield* Effect.forEach(
    projects,
    ({ workspace, args }) =>
      // `tsc` exits non-zero on errors; its report is still complete.
      Effect.map(
        spawner.string(
          ChildProcess.make('node', [tsgo, 'tsc', '--pretty', 'false', ...args], {
            cwd: path.join(root, workspace),
          }),
        ),
        (output) => parseDiagnostics(workspace, output),
      ),
    { concurrency: 4 },
  );
  return reports.flat();
});

/** Counts by workspace and diagnostic, in workspace order and then by diagnostic. */
export const countDiagnostics = (
  diagnostics: readonly EffectDiagnostic[],
  severity: Severity,
): Scoreboard => {
  const counts = new Map<string, Map<string, number>>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === severity) {
      const rules = counts.get(diagnostic.workspace) ?? new Map<string, number>();
      rules.set(diagnostic.rule, (rules.get(diagnostic.rule) ?? 0) + 1);
      counts.set(diagnostic.workspace, rules);
    }
  }
  return Object.fromEntries(
    Array.from(counts, ([workspace, rules]) => [
      workspace,
      Object.fromEntries([...rules].sort(([a], [b]) => Order.String(a, b))),
    ]),
  );
};

/** A rise and every diagnostic of its rule in its workspace; the new ones are among them. */
export const describeRise = (
  { workspace, pattern, baseline, current }: Change,
  severity: Severity,
  diagnostics: readonly EffectDiagnostic[],
) => {
  const lines = new Map<string, number[]>();
  for (const diagnostic of diagnostics) {
    if (
      diagnostic.severity === severity &&
      diagnostic.workspace === workspace &&
      diagnostic.rule === pattern
    ) {
      lines.set(diagnostic.file, [...(lines.get(diagnostic.file) ?? []), diagnostic.line]);
    }
  }
  return [
    `  ${workspace} effect(${pattern}) ${severity}s: ${baseline} -> ${current}`,
    ...Array.from(lines, ([file, at]) => `    ${file}: ${at.join(', ')}`),
  ].join('\n');
};

/** The baseline's counts, with a section for each counted severity. */
const Baseline = Schema.Struct({
  warning: ScoreboardSchema,
});
export type Baseline = typeof Baseline.Type;
const BaselineJson = Schema.fromJsonString(Baseline, { space: 2 });

export const readEffectDiagnosticsBaseline = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* Schema.decodeEffect(BaselineJson)(yield* fs.readFileString(yield* baselineFile));
});

/** Today's counts, as the baseline file stores them. */
export const baselineOf = (diagnostics: readonly EffectDiagnostic[]): Baseline => ({
  warning: countDiagnostics(diagnostics, 'warning'),
});

export const writeEffectDiagnosticsBaseline = Effect.fnUntraced(function* (board: Baseline) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* Schema.encodeEffect(BaselineJson)(board);
  yield* fs.writeFileString(yield* baselineFile, `${text}\n`);
});

import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import { expect, layer } from '@effect/vitest';
import { Effect, FileSystem, Layer, Path, Schema } from 'effect';
import { moduleSpecifiers, repositoryRoot } from './effect-migration.ts';

/**
 * The folder order of `apps/agent/src`, from "Target structure" in
 * docs/effect-migration.md:
 *
 *     contract < config < session, models, integrations < tools < wisp < execution < engine.ts
 *
 * A file imports only its own folder and the folders to its left. Folders on
 * one level don't import each other. Every import counts: relative paths,
 * `import type`, and the package's own `@wisp/agent/...` specifiers, which the
 * catalog uses and which resolve through the package's `exports`. There is no
 * baseline.
 */
const levels: readonly (readonly string[])[] = [
  ['contract'],
  ['config'],
  ['session', 'models', 'integrations'],
  ['tools'],
  ['wisp'],
  ['execution'],
  ['engine.ts'],
];

const order = levels.map((names) => names.join(', ')).join(' < ');
const levelOf = new Map(levels.flatMap((names, level) => names.map((name) => [name, level])));

const agentFolder = 'apps/agent';
const packageName = '@wisp/agent';

/** The folder of a path relative to `src/`; a file at the root is its own folder. */
const folderOf = (file: string) => file.split('/')[0] ?? file;

/** `a/b/../c` as `a/c`; `undefined` when it leaves `src/`. */
const normalize = (segments: readonly string[]): string | undefined => {
  const out: string[] = [];
  for (const segment of segments) {
    if (segment === '..') {
      if (out.pop() === undefined) {
        return undefined;
      }
    } else if (segment !== '.' && segment !== '') {
      out.push(segment);
    }
  }
  return out.join('/');
};

const PackageJson = Schema.fromJsonString(
  Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) }),
);

/** The `src/` file an export target names: `./src/x.ts`, or `./dist/x.js` built from `src/x.ts`. */
const exportSource = (target: string): string | undefined => {
  if (target.startsWith('./src/')) {
    return target.slice('./src/'.length);
  }
  if (target.startsWith('./dist/') && target.endsWith('.js')) {
    return `${target.slice('./dist/'.length, -'.js'.length)}.ts`;
  }
  return undefined;
};

/** Resolves `@wisp/agent/<subpath>` through the package's `exports`, as Node does. */
const resolveExport = (
  exports: Readonly<Record<string, string>>,
  specifier: string,
): string | undefined => {
  const subpath = `.${specifier.slice(packageName.length)}`;
  const exact = exports[subpath];
  if (exact !== undefined) {
    return exportSource(exact);
  }
  for (const [key, target] of Object.entries(exports)) {
    const [prefix, suffix, extra] = key.split('*');
    if (
      prefix !== undefined &&
      suffix !== undefined &&
      extra === undefined &&
      subpath.startsWith(prefix) &&
      subpath.endsWith(suffix) &&
      subpath.length >= prefix.length + suffix.length
    ) {
      const match = subpath.slice(prefix.length, subpath.length - suffix.length);
      return exportSource(target.replace('*', match));
    }
  }
  return undefined;
};

type Import = { readonly file: string; readonly specifier: string };

const describeImport = ({ file, specifier }: Import) => `src/${file} imports '${specifier}'`;

/** Every import in `src/` that breaks the folder order, with what to do about it. */
const layerViolations = (
  sources: readonly { readonly file: string; readonly specifiers: readonly string[] }[],
  exports: Readonly<Record<string, string>>,
) =>
  sources.flatMap(({ file, specifiers }) => {
    const from = folderOf(file);
    const fromLevel = levelOf.get(from);
    if (fromLevel === undefined) {
      return [
        `src/${file} is in ${from}, which is not in the agent's folder order (${order}); put it in one of those folders`,
      ];
    }
    return specifiers.flatMap((specifier): string[] => {
      const at: Import = { file, specifier };
      const target = specifier.startsWith('.')
        ? normalize([...file.split('/').slice(0, -1), ...specifier.split('/')])
        : specifier === packageName || specifier.startsWith(`${packageName}/`)
          ? resolveExport(exports, specifier)
          : null;
      if (target === null) {
        return [];
      }
      if (target === undefined) {
        return [
          `${describeImport(at)}, which does not resolve to a file in src/; import a file of the package by a path that does`,
        ];
      }
      const to = folderOf(target);
      if (to === from) {
        return [];
      }
      const toLevel = levelOf.get(to);
      if (toLevel === undefined) {
        return [`${describeImport(at)}, which is in ${to}, outside the folder order (${order})`];
      }
      if (toLevel === fromLevel) {
        return [
          `${describeImport(at)}: ${from}/ and ${to}/ sit on one level of ${order}, so neither imports the other; move what they share to a folder on their left`,
        ];
      }
      if (toLevel > fromLevel) {
        return [
          `${describeImport(at)}: ${to}/ is to the right of ${from}/ in ${order}; move what ${from}/ needs into ${from}/ or a folder on its left`,
        ];
      }
      return [];
    });
  });

const readAgent = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = path.join(yield* repositoryRoot, agentFolder);
  const { exports } = yield* Schema.decodeEffect(PackageJson)(
    yield* fs.readFileString(path.join(workspace, 'package.json')),
  );
  const folder = path.join(workspace, 'src');
  const entries = yield* fs.readDirectory(folder, { recursive: true });
  const sources = yield* Effect.forEach(
    entries.filter((entry) => entry.endsWith('.ts')).sort(),
    (entry) =>
      Effect.map(fs.readFileString(path.join(folder, entry)), (text) => ({
        file: entry.split(path.sep).join('/'),
        specifiers: moduleSpecifiers(text),
      })),
  );
  return { sources, exports };
});

layer(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))((it) => {
  it.effect("the agent's folders import only the folders to their left", () =>
    Effect.gen(function* () {
      const { sources, exports } = yield* readAgent;
      expect(layerViolations(sources, exports)).toEqual([]);
    }),
  );

  it.effect('the check reads relative, type and package imports', () =>
    Effect.sync(() => {
      const exports = {
        './tool': './src/tools/index.ts',
        './reasoning': './dist/models/reasoning.js',
        './contract/*': './src/contract/*.ts',
      };
      expect(
        layerViolations(
          [
            { file: 'contract/game.ts', specifiers: ['../execution/errors.ts'] },
            { file: 'models/x.ts', specifiers: ['../integrations/web/web-fetch.ts'] },
            {
              file: 'config/x.ts',
              specifiers: ['@wisp/agent/tool', '@wisp/agent/contract/memory'],
            },
            { file: 'contract/x.ts', specifiers: ['@wisp/agent/reasoning', '@wisp/agent/missing'] },
            { file: 'wisp/tools/x.ts', specifiers: ['@wisp/agent/tool', 'effect', './y.ts'] },
            { file: 'other/x.ts', specifiers: [] },
          ],
          exports,
        ).map((problem) => problem.split(/[,:] /)[0]),
      ).toEqual([
        "src/contract/game.ts imports '../execution/errors.ts'",
        "src/models/x.ts imports '../integrations/web/web-fetch.ts'",
        "src/config/x.ts imports '@wisp/agent/tool'",
        "src/contract/x.ts imports '@wisp/agent/reasoning'",
        "src/contract/x.ts imports '@wisp/agent/missing'",
        'src/other/x.ts is in other',
      ]);
    }),
  );
});

import { expect, it } from '@effect/vitest';
import {
  ByteSize,
  ConfigProvider,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  PlatformError,
} from 'effect';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import * as AgentConfig from '../src/config/agent-config.ts';
import { errorText } from '../src/contract/errors.ts';
import { readContent, readSkills } from '../src/wisp/content.ts';
import * as Wisp from '../src/wisp/wisp-agent.ts';

/** A source checkout's settings: none of the agent's variables are set. */
const sourceConfig = AgentConfig.layer.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
);
const node = Layer.merge(NodeFileSystem.layer, NodePath.layer);

/** A temporary content root with `files` written under it. */
const contentRoot = Effect.fnUntraced(function* (files: Record<string, string | undefined>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'wisp-skills-' });
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    if (text === undefined) {
      yield* fs.makeDirectory(file, { recursive: true });
      continue;
    }
    yield* fs.makeDirectory(path.dirname(file), { recursive: true });
    yield* fs.writeFileString(file, text);
  }
  return root;
});

it.effect('skills are the folders with a SKILL.md; other entries are skipped', () =>
  Effect.gen(function* () {
    const root = yield* contentRoot({
      'skills/combat/SKILL.md':
        '---\r\nname: combat\r\ndescription: Read the combat log.\r\n---\r\nUse wow__read_combat.\r\n',
      'skills/empty': undefined,
      'skills/README.md': 'Not a skill.',
    });
    expect(yield* readSkills(root)).toEqual([
      {
        name: 'combat',
        description: 'Read the combat log.',
        instructions: 'Use wow__read_combat.',
      },
    ]);
  }).pipe(Effect.provide(node)),
);

/** A stat of an entry of `type`. */
const info = (type: FileSystem.File.Type): FileSystem.File.Info => ({
  type,
  mtime: Option.none(),
  atime: Option.none(),
  birthtime: Option.none(),
  dev: 0n,
  ino: Option.none(),
  mode: 0,
  nlink: Option.none(),
  uid: Option.none(),
  gid: Option.none(),
  rdev: Option.none(),
  size: ByteSize.bytes(0),
  blksize: Option.none(),
  blocks: Option.none(),
});

it.effect(
  'an entry that is not a folder is skipped by its stat, whatever reading under it fails with',
  () => {
    const failure = (method: string, pathOrDescriptor: string) =>
      PlatformError.systemError({
        _tag: 'BadResource',
        module: 'FileSystem',
        method,
        pathOrDescriptor,
        description: 'Not a folder',
      });
    const name = (file: string) => file.split(/[\\/]/).slice(-2).join('/');
    // pkg's snapshot does not fail a read under a file with ENOTDIR, so the stat decides.
    const fs = FileSystem.layerNoop({
      readDirectory: () => Effect.succeed(['combat', 'notes.txt', 'gone']),
      stat: (file) => {
        const entry = name(file);
        if (entry === 'skills/gone') {
          return Effect.fail(
            PlatformError.systemError({
              _tag: 'NotFound',
              module: 'FileSystem',
              method: 'stat',
              pathOrDescriptor: file,
            }),
          );
        }
        return Effect.succeed(info(entry === 'skills/notes.txt' ? 'File' : 'Directory'));
      },
      readFileString: (file) =>
        name(file) === 'combat/SKILL.md'
          ? Effect.succeed('---\nname: combat\ndescription: Read the combat log.\n---\nBody')
          : Effect.fail(failure('readFileString', file)),
    });
    return Effect.gen(function* () {
      const skills = yield* readSkills('root');
      expect(skills.map((skill) => skill.name)).toEqual(['combat']);
    }).pipe(Effect.provide([fs, NodePath.layer]));
  },
);

/** How reading the skills of a content root with `files` fails. */
const failure = (files: Record<string, string>) =>
  Effect.flatMap(contentRoot(files), (root) => Effect.flip(readSkills(root)));

it.effect('a skill whose frontmatter is missing or names another folder fails to load', () =>
  Effect.gen(function* () {
    expect(errorText(yield* failure({ 'skills/combat/SKILL.md': 'Use wow__read_combat.' }))).toBe(
      'Skill without frontmatter: combat',
    );
    expect(
      errorText(
        yield* failure({
          'skills/combat/SKILL.md': '---\nname: loot\ndescription: Loot.\n---\nBody',
        }),
      ),
    ).toBe('Skill frontmatter must name its folder and describe it: combat');
  }).pipe(Effect.provide(node)),
);

it.effect("Wisp's own skills all load", () =>
  Effect.gen(function* () {
    const { contentRoot } = yield* AgentConfig.AgentConfig;
    const { skills } = yield* readContent(contentRoot);
    expect(skills.length).toBeGreaterThan(0);
  }).pipe(Effect.provide([node, sourceConfig])),
);

it.effect('content retries a failed read and shares the successful load across turns', () => {
  let reads = 0;
  const fs = FileSystem.layerNoop({
    readDirectory: () => Effect.succeed([]),
    readFileString: (file) =>
      Effect.suspend(() => {
        reads++;
        return reads === 1
          ? Effect.fail(
              PlatformError.systemError({
                _tag: 'NotFound',
                module: 'FileSystem',
                method: 'readFileString',
                pathOrDescriptor: file,
              }),
            )
          : Effect.yieldNow.pipe(Effect.as('Instructions'));
      }),
  });
  return Effect.gen(function* () {
    const { content } = yield* Wisp.WispAgent;
    expect(yield* Effect.flip(content)).toMatchObject({ _tag: 'HostError' });
    const loaded = yield* Effect.all([content, content], { concurrency: 2 });
    expect(loaded[0]).toEqual({ system: 'Instructions', skills: [] });
    expect(loaded[1]).toBe(loaded[0]);
    expect(yield* content).toBe(loaded[0]);
    expect(reads).toBe(2);
  }).pipe(Effect.provide(Wisp.layer), Effect.provide([fs, sourceConfig]));
});

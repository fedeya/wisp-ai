import { expect, it } from '@effect/vitest';
import { ConfigProvider, Effect, FileSystem, Layer, Path, PlatformError } from 'effect';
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

/**
 * The skills of a `skills` folder with a `combat` skill and a `notes.txt` file,
 * where reading under the file fails as the platform does, with `code`.
 */
const skillsBesideFile = (code: string) =>
  readSkills('root').pipe(
    Effect.provide([
      FileSystem.layerNoop({
        readDirectory: () => Effect.succeed(['combat', 'notes.txt']),
        readFileString: (file) =>
          file.includes('combat')
            ? Effect.succeed('---\nname: combat\ndescription: Read the combat log.\n---\nBody')
            : Effect.fail(
                PlatformError.systemError({
                  _tag: 'BadResource',
                  module: 'FileSystem',
                  method: 'readFileString',
                  pathOrDescriptor: file,
                  cause: { code },
                }),
              ),
      }),
      NodePath.layer,
    ]),
  );

// Windows answers a read under a file with ENOENT, so the real file system above
// never reaches the ENOTDIR check that Linux and pkg's snapshot need.
it.effect(
  'a file is not a skill when reading under it fails with ENOTDIR; other failures fail the load',
  () =>
    Effect.gen(function* () {
      const skills = yield* skillsBesideFile('ENOTDIR');
      expect(skills.map((skill) => skill.name)).toEqual(['combat']);
      expect(yield* Effect.flip(skillsBesideFile('EACCES'))).toMatchObject({ _tag: 'HostError' });
    }),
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

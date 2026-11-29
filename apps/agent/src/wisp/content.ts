// @effect-migrated
import { Effect, FileSystem, Path, Schema } from 'effect';
import type { PlatformError } from 'effect';
import { HostError } from '../contract/errors.ts';

/**
 * The authored instructions and skills in the source tree. The packaged engine
 * ships them as assets next to its entry point instead, and names that folder
 * in `AgentConfig.contentRoot`.
 */
const sourceContentRoot = new URL('./', import.meta.url);

export interface AuthoredSkill {
  name: string;
  description: string;
  instructions: string;
}

/** A `SKILL.md` whose frontmatter is missing, or does not name its folder and describe it. */
class InvalidSkill extends Schema.TaggedError<InvalidSkill>()('InvalidSkill', {
  folder: Schema.String,
  message: Schema.String,
}) {}

const readInstructions = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(root, 'instructions.md'));
});

/** `effect`, or `undefined` when what it reads is not there. */
const unlessNotFound = <A>(effect: Effect.Effect<A, PlatformError.PlatformError>) =>
  effect.pipe(
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(undefined)),
    Effect.mapError((cause) => new HostError({ cause })),
  );

/**
 * Reads every `skills/<name>/SKILL.md`; the frontmatter name must match its folder.
 * Entries are listed by name and told apart by a stat of each: the packaged
 * engine reads these files from pkg's snapshot, whose readdir ignores
 * `withFileTypes`.
 */
export const readSkills = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(root, 'skills');
  const names = yield* fs
    .readDirectory(directory)
    .pipe(Effect.mapError((cause) => new HostError({ cause })));
  const skills = yield* Effect.forEach(
    names,
    Effect.fnUntraced(function* (name) {
      const folder = path.join(directory, name);
      // A file, or an entry gone since the listing, is not a skill.
      const entry = yield* unlessNotFound(fs.stat(folder));
      if (entry?.type !== 'Directory') return undefined;
      // Nor is a folder without SKILL.md.
      const file = yield* unlessNotFound(fs.readFileString(path.join(folder, 'SKILL.md')));
      if (file === undefined) return undefined;
      return yield* parseSkill(name, file).pipe(
        Effect.mapError((cause) => new HostError({ cause })),
      );
    }),
    { concurrency: 'unbounded' },
  );
  return skills.filter((skill) => skill !== undefined).sort((a, b) => a.name.localeCompare(b.name));
});

const parseSkill = Effect.fnUntraced(function* (
  folder: string,
  file: string,
): Effect.fn.Return<AuthoredSkill, InvalidSkill> {
  const text = file.replace(/\r\n/g, '\n');
  const [, frontmatter, body] = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text) ?? [];
  if (frontmatter === undefined || body === undefined) {
    return yield* new InvalidSkill({ folder, message: 'Skill without frontmatter: ' + folder });
  }
  const field = (key: string) =>
    new RegExp('^' + key + ':\\s*(.+)$', 'm').exec(frontmatter)?.[1]?.trim();
  const name = field('name');
  const description = field('description');
  if (name !== folder || !description) {
    return yield* new InvalidSkill({
      folder,
      message: 'Skill frontmatter must name its folder and describe it: ' + folder,
    });
  }
  return { name, description, instructions: body.trim() };
});

/** Reads the instructions and skills in `root`, or in the source tree's folder when it is unset. */
export const readContent = Effect.fn('WispAgent.readContent')(function* (
  contentRoot: string | undefined,
) {
  const path = yield* Path.Path;
  const root =
    contentRoot ??
    (yield* path
      .fromFileUrl(sourceContentRoot)
      .pipe(Effect.mapError((cause) => new HostError({ cause }))));
  const [instructions, skills] = yield* Effect.all(
    [
      readInstructions(root).pipe(Effect.mapError((cause) => new HostError({ cause }))),
      readSkills(root),
    ],
    { concurrency: 2 },
  );
  return { instructions, skills };
});

import * as NodeServices from '@effect/platform-node/NodeServices';
import { assert, layer } from '@effect/vitest';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Effect, FileSystem, Path, Schema } from 'effect';
import { newChat } from '#/chat';
import type { Chat } from '#/session';
import { withChats } from '../storage-fixture.ts';

const Printed = Schema.fromJsonString(
  Schema.Struct({ messages: Schema.Finite, references: Schema.Finite, backup: Schema.String }),
);

/** Each test runs the script in a new Node process, which a loaded CI runner can take seconds to start. */
const PROCESS_TIMEOUT = 60_000;

/** How a run of the script ended. */
interface Ran {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `scripts/migrate-replies.ts` on the data folder `root`. */
const migrateRepliesIn = (root: string) =>
  Effect.callback<Ran>((resume) => {
    execFile(
      process.execPath,
      ['scripts/migrate-replies.ts'],
      {
        cwd: fileURLToPath(new URL('../..', import.meta.url)),
        env: { ...process.env, WISP_DATA_DIR: root },
        windowsHide: true,
      },
      (error, stdout, stderr) =>
        resume(Effect.succeed({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr })),
    );
  });

/** A data folder for one test, its database, and the chats saved in it first. */
const dataFolder = Effect.fnUntraced(function* (saved: readonly Chat[]) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'wisp-migrate-replies-' });
  yield* fs.makeDirectory(path.join(root, 'runtime'));
  const file = path.join(root, 'runtime', 'wisp.sqlite');
  yield* withChats(file, (seed) => Effect.andThen(seed.load, seed.save(saved)));
  return { root, file };
});

/** The backups the script left next to the database. */
const backups = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const names = yield* fs.readDirectory(path.join(root, 'runtime'));
    return names.filter((name) => /^wisp\.before-rich-stream-\d+\.sqlite$/.test(name));
  });

const legacyReply: Chat = {
  ...newChat('legacy', 'game'),
  messages: [
    { role: 'user', text: '|Hspell:11070:0|h[Descarga de Escarcha mejorada]|h' },
    { role: 'assistant', text: '**Descarga de Escarcha mejorada** y [Zona](map:1411:45:62.5).' },
  ],
};

layer(NodeServices.layer)('scripts/migrate-replies.ts', (it) => {
  it.effect(
    'backs the database up, converts the legacy replies and prints the counts',
    () =>
      Effect.gen(function* () {
        const { root, file } = yield* dataFolder([legacyReply]);
        const ran = yield* migrateRepliesIn(root);
        assert.strictEqual(ran.code, 0, ran.stderr);
        const printed = yield* Schema.decodeEffect(Printed)(ran.stdout.trim());
        assert.deepStrictEqual([printed.messages, printed.references], [1, 2]);
        assert.deepStrictEqual(yield* backups(root), [(yield* Path.Path).basename(printed.backup)]);
        const [chat] = yield* withChats(file, (chats) => chats.load);
        assert.isDefined(chat?.messages[1]?.references);
        // The backup holds the chats as they were.
        const [before] = yield* withChats(printed.backup, (chats) => chats.load);
        assert.isUndefined(before?.messages[1]?.references);
      }),
    PROCESS_TIMEOUT,
  );

  it.effect(
    'refuses while a turn is working, says so first and changes nothing',
    () =>
      Effect.gen(function* () {
        const { root, file } = yield* dataFolder([
          legacyReply,
          { ...newChat('working', 'game'), status: 'working' },
        ]);
        const ran = yield* migrateRepliesIn(root);
        assert.strictEqual(ran.code, 1);
        assert.strictEqual(ran.stdout, '');
        // The script's own message comes first, where Node printed a code frame before it.
        assert.match(
          ran.stderr.split('\n')[0] ?? '',
          /Wait for active turns and stop Wisp before migrating\.$/,
        );
        assert.deepStrictEqual(yield* backups(root), []);
        const [chat] = yield* withChats(file, (chats) => chats.load);
        assert.isUndefined(chat?.messages[1]?.references);
      }),
    PROCESS_TIMEOUT,
  );

  it.effect(
    'refuses a working turn that only the legacy chats.json held',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'wisp-migrate-replies-' });
        yield* fs.makeDirectory(path.join(root, 'runtime'));
        // No database yet: loading the chats imports this file first.
        yield* fs.writeFileString(
          path.join(root, 'runtime', 'chats.json'),
          JSON.stringify([legacyReply, { ...newChat('working', 'game'), status: 'working' }]),
        );
        const ran = yield* migrateRepliesIn(root);
        assert.strictEqual(ran.code, 1);
        assert.match(
          ran.stderr.split('\n')[0] ?? '',
          /Wait for active turns and stop Wisp before migrating\.$/,
        );
        assert.deepStrictEqual(yield* backups(root), []);
      }),
    PROCESS_TIMEOUT,
  );
});

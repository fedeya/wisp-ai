import * as NodeServices from '@effect/platform-node/NodeServices';
import { expect, layer } from '@effect/vitest';
import path from 'node:path';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import { Effect, FileSystem, Layer, Option } from 'effect';
import { newChat } from '../src/chat/chat-lifecycle.ts';
import {
  applicationDatabaseFile,
  copyDatabaseSnapshot,
  findApplicationDatabase,
} from '@wisp/db/application-file';
import { openChats, temporaryDatabase, withChats } from './storage-fixture.ts';

const chat = () => ({
  ...newChat('history', 'game'),
  agentSession: 'engine',
  messages: [{ role: 'user' as const, text: 'Keep history 🧙' }],
});

/** A temporary folder that the test's scope removes. */
const temporaryRoot = Effect.map(temporaryDatabase, path.dirname);

layer(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom))(
  'the application database file',
  (it) => {
    it.effect(
      'JSON installations initialize the canonical application database and retain the source',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* temporaryRoot;
          const original = chat();
          const bytes = JSON.stringify([original], null, 2);
          yield* fs.writeFileString(path.join(root, 'chats.json'), bytes);
          expect(yield* findApplicationDatabase(root)).toEqual(Option.none());
          const loaded = yield* withChats(applicationDatabaseFile(root), (store) => store.load);
          expect(loaded[0]).toMatchObject(original);
          expect(yield* findApplicationDatabase(root)).toEqual(
            Option.some(path.join(root, 'wisp.sqlite')),
          );
          expect(yield* fs.readFileString(path.join(root, 'chats.json'))).toBe(bytes);
        }),
    );

    it.effect(
      'installation snapshots include live WAL pages, preserve source sessions and never overwrite a destination',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const root = yield* temporaryRoot;
          const sourceFile = applicationDatabaseFile(path.join(root, 'source'));
          const targetFile = applicationDatabaseFile(path.join(root, 'target'));
          // The source stays open while it is copied.
          const source = yield* openChats(sourceFile);
          yield* source.load;
          yield* source.save([chat()]);
          expect((yield* fs.readFile(sourceFile + '-wal')).length).toBeGreaterThan(0);
          yield* copyDatabaseSnapshot(sourceFile, targetFile);
          // The destination's own instance identity does not resume the source engine.
          yield* withChats(targetFile, (target) =>
            Effect.gen(function* () {
              const history = yield* target.load;
              expect(history[0]?.messages).toEqual(chat().messages);
              expect(history[0]?.agentSession).toBeUndefined();
              yield* target.save([]);
            }),
          );
          const again = yield* Effect.flip(copyDatabaseSnapshot(sourceFile, targetFile));
          expect(again).toMatchObject({ _tag: 'PlatformError', reason: { _tag: 'AlreadyExists' } });
          expect(yield* withChats(targetFile, (reopened) => reopened.load)).toEqual([]);
          expect(
            (yield* fs.readDirectory(path.dirname(targetFile))).some((name) =>
              name.startsWith('.wisp-import-'),
            ),
          ).toBe(false);
        }),
    );

    it.effect('a failed snapshot preserves its source and does not publish an empty database', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* temporaryRoot;
        const source = path.join(root, 'invalid.sqlite');
        const target = applicationDatabaseFile(path.join(root, 'destination'));
        yield* fs.writeFileString(source, 'invalid SQLite');
        const failed = yield* Effect.exit(copyDatabaseSnapshot(source, target));
        expect(failed._tag).toBe('Failure');
        expect(yield* fs.readFileString(source)).toBe('invalid SQLite');
        expect(yield* fs.exists(target)).toBe(false);
        expect(
          (yield* fs.readDirectory(path.dirname(target))).filter((name) =>
            name.startsWith('.wisp-import-'),
          ),
        ).toEqual([]);
      }),
    );
  },
);

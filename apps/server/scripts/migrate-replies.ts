import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, backup } from 'node:sqlite';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import { Effect, Layer, Schema } from 'effect';
import * as Sql from '@wisp/db/sql-database';
import { preparePrivateDatabase } from '@wisp/db/private-file';
import { applicationDatabaseFile } from '@wisp/db/application-file';
import { ChatRepository, layer as chatLayer } from '../src/chat/repo.ts';
import { migrateReplies } from '../src/migrations/replies.ts';
import { errorMessage } from '#/platform/errors';

/** The database could not be backed up before the migration; nothing was changed. */
class BackupFailed extends Schema.TaggedError<BackupFailed>()('BackupFailed', {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

// Run with Wisp stopped. The legacy JSON is imported by the chat repository if needed.
const root = process.env.WISP_DATA_DIR || fileURLToPath(new URL('../../..', import.meta.url));
const file = applicationDatabaseFile(path.join(root, 'runtime'));
const program = Effect.gen(function* () {
  const store = yield* ChatRepository;
  const chats = yield* store.load;
  const destination = path.join(root, `runtime/wisp.before-rich-stream-${Date.now()}.sqlite`);
  const snapshot = yield* Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(file, { readOnly: true })),
    (db) => Effect.sync(() => db.close()),
  );
  if (snapshot.prepare("SELECT id FROM chats WHERE status = 'working' LIMIT 1").get()) {
    return yield* Effect.fail(Error('Wait for active turns and stop Wisp before migrating.'));
  }
  yield* preparePrivateDatabase(destination);
  yield* Effect.tryPromise({
    try: () => backup(snapshot, destination),
    catch: (cause) => new BackupFailed({ message: errorMessage(cause), cause }),
  });
  const { chats: migrated, ...result } = migrateReplies(chats);
  yield* store.save(migrated);
  return { ...result, backup: destination };
});
const result = await Effect.runPromise(
  program.pipe(
    Effect.scoped,
    Effect.provide(NodeFileSystem.layer),
    Effect.provide(
      chatLayer().pipe(
        Layer.provide(Sql.layer(file)),
        Layer.provide([NodeFileSystem.layer, NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
      ),
    ),
  ),
);
console.log(JSON.stringify(result));

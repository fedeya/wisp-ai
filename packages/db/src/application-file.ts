// @effect-migrated
import path from 'node:path';
import * as SqliteClient from '@effect/sql-sqlite-node/SqliteClient';
import { Effect, FileSystem, Option } from 'effect';
import { SecureRandom } from 'effect/crypto';
import * as Reactivity from 'effect/reactivity/Reactivity';
import { preparePrivateDatabase } from './private-file.ts';

export const DATABASE_NAME = 'wisp.sqlite';

/** The application database in a runtime folder. */
export const applicationDatabaseFile = (runtime: string) => path.join(runtime, DATABASE_NAME);

/** The runtime folder's application database, if it has one. */
export const findApplicationDatabase = Effect.fn('ApplicationFile.find')(function* (
  runtime: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = applicationDatabaseFile(runtime);
  return yield* fs.access(file).pipe(
    Effect.as(Option.some(file)),
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeedNone),
  );
});

const removeTemporarySnapshot = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const suffix of ['', '-wal', '-shm']) {
    yield* fs
      .remove(file + suffix)
      .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.void));
  }
});

/**
 * Copies the database at `source` to `destination`, keeping `source` intact.
 * SQLite's backup API includes committed WAL pages, which copying the main
 * file alone would leave out of an open database. The copy is published in
 * one step and never replaces a file already at `destination`.
 */
export const copyDatabaseSnapshot = Effect.fn('ApplicationFile.copySnapshot')(function* (
  source: string,
  destination: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const temporary = path.join(
    path.dirname(destination),
    `.wisp-import-${yield* random.uuidV4()}.sqlite`,
  );
  const copy = Effect.gen(function* () {
    yield* preparePrivateDatabase(temporary);
    // The source connection closes before the copy is published.
    yield* Effect.scoped(
      SqliteClient.make({ filename: source, readonly: true }).pipe(
        Effect.flatMap((client) => client.backup(temporary)),
        Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make),
      ),
    );
    // Both paths are in the same directory, so the link publishes the whole file.
    yield* fs.link(temporary, destination);
  });
  // The temporary copy and its sidecars go however the copy ends.
  const copied = yield* Effect.exit(copy);
  yield* removeTemporarySnapshot(temporary);
  return yield* copied;
}, Effect.uninterruptible);

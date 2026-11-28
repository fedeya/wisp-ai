// @effect-migrated
import path from 'node:path';
import { Effect, FileSystem } from 'effect';
import { SecureRandom } from 'effect/crypto';

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, index) => byte === b[index]);

/**
 * Writes `contents` to `file` as an owner-only backup taken before a
 * migration. Only complete backups are published, and a backup already in
 * place with the same contents is kept; one with other contents fails.
 */
export const writeMigrationBackup = Effect.fn('PrivateFile.writeMigrationBackup')(function* (
  file: string,
  contents: Uint8Array,
) {
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const temporary = `${file}.${yield* random.uuidV4()}.tmp`;
  const write = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(temporary, { flag: 'wx', mode: 0o600 });
      yield* handle.writeAll(contents);
      yield* handle.sync;
    }),
  );
  // Publish only complete backups and preserve any backup already in place.
  const publish = fs
    .link(temporary, file)
    .pipe(
      Effect.catchReason('PlatformError', 'AlreadyExists', (_, error) =>
        fs
          .readFile(file)
          .pipe(
            Effect.flatMap((existing) =>
              sameBytes(existing, contents) ? Effect.void : Effect.fail(error),
            ),
          ),
      ),
    );
  // The temporary file goes however the write ends; failing to remove it fails the backup.
  const written = yield* Effect.exit(write.pipe(Effect.andThen(publish)));
  yield* fs
    .remove(temporary)
    .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.void));
  return yield* written;
}, Effect.uninterruptible);

/**
 * Creates the database file owner-only before SQLite opens it, and tightens
 * any sidecar files already there: SQLite gives new WAL and SHM files the
 * database's mode on POSIX.
 */
export const preparePrivateDatabase = Effect.fn('PrivateFile.prepareDatabase')(function* (
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 });
  // An existing database is never opened outside SQLite: closing an unrelated
  // descriptor can release another connection's POSIX advisory locks.
  yield* Effect.scoped(fs.open(file, { flag: 'wx', mode: 0o600 })).pipe(
    Effect.catchReason('PlatformError', 'AlreadyExists', () => Effect.void),
  );
  yield* protectDatabasePermissions(file);
});

/** Makes the database file and its sidecars owner-only on POSIX. */
export const protectDatabasePermissions = Effect.fn('PrivateFile.protectDatabase')(function* (
  file: string,
) {
  if (process.platform === 'win32') return;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.chmod(file, 0o600);
  for (const suffix of ['-wal', '-shm']) {
    yield* fs
      .chmod(file + suffix, 0o600)
      .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.void));
  }
});

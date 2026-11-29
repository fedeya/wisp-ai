// @effect-migrated
// Converts the replies saved before the rich reply stream, offline: run it with
// Wisp stopped, as `migrate-replies.ts`, with the data folder in WISP_DATA_DIR
// (the resource root when unset). It backs the database up first and prints
// what it converted as JSON.
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeRuntime from '@effect/platform-node/NodeRuntime';
import * as NodeServices from '@effect/platform-node/NodeServices';
import * as SqliteClient from '@effect/sql-sqlite-node/SqliteClient';
import { Cause, Clock, Console, Effect, Layer, Path, Schema } from 'effect';
import { Command } from 'effect/cli';
import * as Reactivity from 'effect/reactivity/Reactivity';
import { applicationDatabaseFile, copyDatabaseSnapshot } from '@wisp/db/application-file';
import * as Sql from '@wisp/db/sql-database';
import { ChatRepository, chatRepositoryLayer } from '#/chat';
import * as AppConfig from '#/platform/config';
import { migrateReplies } from '../src/migrations/replies.ts';

/** A turn is still working in the database; nothing was changed. */
class TurnsActive extends Schema.TaggedError<TurnsActive>()('TurnsActive', {}) {
  override get message() {
    return 'Wait for active turns and stop Wisp before migrating.';
  }
}

/**
 * Whether the database at `file` has a conversation whose turn is working,
 * read on a read-only connection of its own as the saved rows say it: loading
 * restores such a turn as interrupted.
 */
const hasWorkingTurn = (file: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqliteClient.make({ filename: file, readonly: true });
      const rows = yield* sql`SELECT id FROM chats WHERE status = 'working' LIMIT 1`;
      return rows.length > 0;
    }),
  ).pipe(Effect.provideServiceEffect(Reactivity.Reactivity, Reactivity.make));

const migrate = Command.make(
  'migrate-replies',
  {},
  Effect.fn(function* () {
    const path = yield* Path.Path;
    const { paths } = yield* AppConfig.AppConfig;
    const file = applicationDatabaseFile(paths.runtime);
    const run = Effect.gen(function* () {
      const store = yield* ChatRepository;
      // Loading imports a legacy `chats.json` first, so its working turns count too.
      const loaded = yield* store.load;
      if (yield* hasWorkingTurn(file)) {
        return yield* new TurnsActive();
      }
      const backup = path.join(
        paths.runtime,
        `wisp.before-rich-stream-${yield* Clock.currentTimeMillis}.sqlite`,
      );
      yield* copyDatabaseSnapshot(file, backup);
      const { chats: migrated, ...result } = migrateReplies(loaded);
      yield* store.save(migrated);
      return { ...result, backup };
    });
    const result = yield* run.pipe(
      Effect.provide(chatRepositoryLayer().pipe(Layer.provide(Sql.layer(file)))),
    );
    yield* Console.log(JSON.stringify(result));
  }),
);

migrate.pipe(
  Command.run({ version: '1.0.0' }),
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) ? Effect.void : Console.error(Cause.pretty(cause)),
  ),
  Effect.provide([
    AppConfig.layer,
    NodeServices.layer,
    NodeCrypto.layerDigest,
    NodeCrypto.layerSecureRandom,
  ]),
  NodeRuntime.runMain({ disableErrorReporting: true }),
);

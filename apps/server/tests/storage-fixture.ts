import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import path from 'node:path';
import { Context, Effect, FileSystem, Layer } from 'effect';
import * as Sql from '@wisp/db/sql-database';
import { panels } from '@wisp/db/schema';
import type { Panel } from '@wisp/agent/contract/panels';
import { characterKeysLayer, ChatRepository, chatRepositoryLayer } from '#/chat';
import type { ChatRepositoryOptions } from '#/chat';
import * as Memory from '../src/memory/repo.ts';
import * as ProductImport from '../src/migrations/product-json.ts';
import { decodePanel, encodePanel } from '../src/panels/panel-record.ts';
import * as Panels from '../src/panels/repo.ts';
import * as Routines from '../src/routines/repo.ts';
import { AppVersion } from '../src/platform/app-version.ts';
import * as Turns from '../src/turns/index.ts';

/** The Wisp version the agent history stamps on its sessions. */
export const testVersion = Layer.succeed(AppVersion, AppVersion.of({ version: '9.9.9' }));

/** A database path in a temporary directory that the test's scope removes. */
export const temporaryDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'wisp-storage-' });
  return path.join(root, 'wisp.sqlite');
});

/**
 * The repositories on one connection to `file`, as the server builds them,
 * with the connection itself for tests that check or seed rows.
 */
export const storage = (file: string) =>
  Layer.mergeAll(
    Memory.layer,
    Routines.layer,
    Panels.layer,
    characterKeysLayer,
    Turns.agentHistoryLayer,
    chatRepositoryLayer(),
  ).pipe(
    Layer.provideMerge(ProductImport.layer),
    Layer.provideMerge(Sql.layer(file)),
    Layer.provide([NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest, testVersion]),
  );

/** The services `storage` provides. */
export type Storage = Layer.Success<ReturnType<typeof storage>>;

/** Runs `work` on the repositories opened on `file`, then closes them, as a restart would. */
export const withStorage = <A, E, R>(file: string, work: Effect.Effect<A, E, R>) =>
  work.pipe(Effect.provide(storage(file)));

/** The chat repository alone on its own connection to `file`, as an installation opens it. */
export const chatStorage = (file: string, options: ChatRepositoryOptions = {}) =>
  chatRepositoryLayer(options).pipe(
    Layer.provideMerge(Sql.layer(file)),
    Layer.provide([NodeCrypto.layerSecureRandom, NodeCrypto.layerDigest]),
  );

/** A chat repository on its own connection to `file`, closed with the caller's scope. */
export const openChats = (file: string, options: ChatRepositoryOptions = {}) =>
  Effect.map(Layer.build(chatStorage(file, options)), Context.get(ChatRepository));

/** Runs `work` on a chat repository opened on `file`, then closes it. */
export const withChats = <A, E, R>(
  file: string,
  work: (chats: ChatRepository['Service']) => Effect.Effect<A, E, R>,
  options: ChatRepositoryOptions = {},
) => Effect.scoped(Effect.flatMap(openChats(file, options), work));

/** Writes `value` as the panel rows, in its order. */
export const seedPanels = (value: readonly Panel[]) =>
  Effect.flatMap(Sql.SqlDatabase, ({ db }) => db.insert(panels).values(value.map(encodePanel)));

/** The panel rows, in their saved order. */
export const savedPanels = Effect.flatMap(Sql.SqlDatabase, ({ db }) =>
  db
    .select()
    .from(panels)
    .orderBy(panels.sortIndex)
    .pipe(Effect.map((rows) => rows.map(decodePanel))),
);

import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import path from 'node:path';
import { Effect, FileSystem, Layer } from 'effect';
import * as Sql from '@wisp/db/sql-database';
import { panels } from '@wisp/db/schema';
import type { Panel } from '@wisp/agent/contract/panels';
import * as CharacterKeys from '../src/chat/character-keys.ts';
import * as Memory from '../src/memory/repo.ts';
import * as ProductImport from '../src/migrations/product-json.ts';
import { decodePanel, encodePanel } from '../src/panels/panel-record.ts';
import * as Panels from '../src/panels/repo.ts';
import * as Routines from '../src/routines/repo.ts';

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
  Layer.mergeAll(Memory.layer, Routines.layer, Panels.layer, CharacterKeys.layer).pipe(
    Layer.provideMerge(ProductImport.layer),
    Layer.provideMerge(Sql.layer(file)),
    Layer.provide(NodeCrypto.layerSecureRandom),
  );

/** The services `storage` provides. */
export type Storage = Layer.Success<ReturnType<typeof storage>>;

/** Runs `work` on the repositories opened on `file`, then closes them, as a restart would. */
export const withStorage = <A, E, R>(file: string, work: Effect.Effect<A, E, R>) =>
  work.pipe(Effect.provide(storage(file)));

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

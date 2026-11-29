import { createHash } from 'node:crypto';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { Context, Effect, FileSystem, Layer, Schema, Semaphore } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { rejectUnknownKeys } from '@wisp/protocol/checks';
import { savedRoutine, routineRun } from '@wisp/protocol/routines';
import { panelContent } from '@wisp/agent/contract/panels';
import { MemorySlot } from '@wisp/agent/contract/memory';
import { SqlDatabase, type SqlOrm } from '@wisp/db/sql-database';
import { writeMigrationBackup } from '@wisp/db/private-file';
import {
  routines,
  routineRuns,
  panels,
  memoryScopes,
  memoryEntries,
  metadata,
} from '@wisp/db/schema';
import { importMemory, StoredMemoryEntry } from '../memory/repo.ts';
import { encodePanel } from '../panels/panel-record.ts';
import { encodeRoutine, encodeRun } from '../routines/routine-record.ts';
import { errorMessage } from '#/platform/errors';

// zod's `safeExtend` kept the panel's checks, which hold with these fields added.
const savedPanel = panelContent.mapFields(
  (fields) => ({ ...fields, characterKey: Schema.NonEmptyString, updatedAt: Schema.Finite }),
  { unsafePreserveChecks: true },
);
const decodeSavedPanels = Schema.decodeUnknownEffect(Schema.Array(savedPanel));
export const productImportMarker = 'product-json-import-v1';
const LegacyMemory = Schema.StructWithRest(
  Schema.Struct({
    slot: MemorySlot,
    owner: Schema.NonEmptyString,
    entries: Schema.Array(StoredMemoryEntry),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeLegacyMemory = Schema.decodeUnknownEffect(LegacyMemory);
// Saved routines are strict and runs are not, so each list decodes on its own.
const decodeLegacyRoutines = Schema.decodeUnknownEffect(
  Schema.Struct({ routines: Schema.Array(Schema.Unknown), runs: Schema.Array(Schema.Unknown) }),
);
const decodeSavedRoutines = Schema.decodeUnknownEffect(
  Schema.Array(savedRoutine),
  rejectUnknownKeys,
);
const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(routineRun));

/** The legacy JSON could not be imported; the files and the database were left as they were. */
export class ProductImportError extends Schema.TaggedError<ProductImportError>()(
  'ProductImportError',
  { message: Schema.String },
) {}

/** Like Node's `readFile(file, 'utf8')`: a byte order mark stays in the text. */
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

const sha256 = (contents: Uint8Array | string) =>
  createHash('sha256').update(contents).digest('hex');

const readProductFiles = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const sources: { file: string; original: Uint8Array }[] = [];
  const read = (file: string) =>
    fs.readFile(file).pipe(
      Effect.flatMap((original) => {
        sources.push({ file, original });
        return Effect.try(() => JSON.parse(utf8.decode(original)));
      }),
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined),
    );
  const root = path.dirname(file);
  const rawRoutines = yield* read(path.join(root, 'routines.json'));
  const legacyRoutines = yield* decodeLegacyRoutines(
    rawRoutines === undefined ? { routines: [], runs: [] } : rawRoutines,
  );
  const routineData = {
    routines: yield* decodeSavedRoutines(legacyRoutines.routines),
    runs: (yield* decodeRuns(legacyRoutines.runs)).map((run, i) => ({
      ...rawRoutines?.runs[i],
      ...run,
    })),
  };
  const rawPanels = yield* read(path.join(root, 'panels.json'));
  const panelData = rawPanels === undefined ? [] : rawPanels;
  const validatedPanels = yield* decodeSavedPanels(panelData);
  const importedPanels = validatedPanels.map((panel, i) => ({
    ...panelData[i],
    bindings: panel.bindings,
    references: panel.references,
  }));
  const names = yield* fs
    .readDirectory(path.join(root, 'memory'))
    .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed([])));
  const memories: (typeof LegacyMemory.Type)[] = [];
  for (const name of [...names].sort().filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
    const parsed = yield* decodeLegacyMemory(yield* read(path.join(root, 'memory', name)));
    if (sha256(JSON.stringify([parsed.slot, parsed.owner])) + '.json' !== name) {
      return yield* new ProductImportError({
        message: 'Memory source identity does not match its filename',
      });
    }
    memories.push(parsed);
  }
  for (const { file, original } of sources) {
    const backup = file.replace(/\.json$/, `.pre-sqlite-${sha256(original)}.json`);
    yield* writeMigrationBackup(backup, original);
  }
  const { routines: _routines, runs: _runs, ...routineExtensions } = rawRoutines ?? {};
  return {
    routineRows: routineData.routines.map(encodeRoutine),
    runRows: routineData.runs.map(encodeRun),
    panelRows: importedPanels.map(encodePanel),
    memories,
    markerValue: JSON.stringify({
      sources: sources.map(({ file, original }) => ({
        file: path.relative(root, file),
        sha256: sha256(original),
      })),
      routineExtensions,
    }),
  };
});

const hasDuplicates = (keys: readonly string[]) => new Set(keys).size !== keys.length;

const failed = (cause: unknown) =>
  Effect.fail(new ProductImportError({ message: errorMessage(cause) }));

/** Imports all product domains and their completion marker in one SQLite write transaction. */
const importProductData = Effect.fn('ProductImport.run')(function* (file: string, db: SqlOrm) {
  const hasMarker = () =>
    db.select().from(metadata).where(eq(metadata.key, productImportMarker)).get();
  if (yield* hasMarker()) return;

  const { routineRows, runRows, panelRows, memories, markerValue } = yield* readProductFiles(
    file,
  ).pipe(Effect.catchTag(['PlatformError', 'SchemaError', 'UnknownError'], failed));
  yield* db.$client.withTransaction(
    Effect.gen(function* () {
      if (yield* hasMarker()) return;
      for (const table of [routines, routineRuns, panels, memoryScopes, memoryEntries]) {
        if (yield* db.select().from(table).get()) {
          return yield* new ProductImportError({
            message: 'Uninitialized product database already contains data',
          });
        }
      }
      if (
        hasDuplicates(
          routineRows.map(({ characterKey, id }) => JSON.stringify([characterKey, id])),
        ) ||
        hasDuplicates(runRows.map(({ id }) => id)) ||
        hasDuplicates(
          panelRows.map(({ characterKey, id }) => JSON.stringify([characterKey, id])),
        ) ||
        memories.some(({ entries }) => hasDuplicates(entries.map(({ key }) => key)))
      ) {
        return yield* new ProductImportError({ message: 'Duplicate persisted record identity' });
      }
      for (const row of routineRows) yield* db.insert(routines).values(row);
      for (const row of runRows) yield* db.insert(routineRuns).values(row);
      for (const row of panelRows) yield* db.insert(panels).values(row);
      for (const { slot, owner, entries, ...extras } of memories) {
        yield* importMemory(db, { slot, owner }, entries, JSON.stringify(extras));
      }
      yield* db.insert(metadata).values({ key: productImportMarker, value: markerValue });
    }),
  );
});

/**
 * The one-time import of the routines, panels and memory that Wisp kept in
 * JSON files next to the database before SQLite. The stores run it before
 * they use their tables; it runs one call at a time, and the first call that
 * finds no completion marker imports the files.
 */
export class ProductImport extends Context.Service<
  ProductImport,
  { readonly run: Effect.Effect<void, ProductImportError> }
>()('@wisp/server/migrations/ProductImport') {}

export const layer = Layer.effect(
  ProductImport,
  Effect.gen(function* () {
    const { db, file } = yield* SqlDatabase;
    const fs = yield* FileSystem.FileSystem;
    const random = yield* SecureRandom.SecureRandom;
    const permit = yield* Semaphore.make(1);
    return ProductImport.of({
      run: permit.withPermit(
        importProductData(file, db).pipe(
          Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], failed),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(SecureRandom.SecureRandom, random),
        ),
      ),
    });
  }),
);

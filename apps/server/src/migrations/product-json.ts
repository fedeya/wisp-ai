// @effect-migrated
import { eq } from 'drizzle-orm';
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect';
import { Digest } from 'effect/crypto';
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
import { importMemory, StoredMemoryEntry } from '#/memory';
import { encodePanel } from '#/panels';
import { encodeRoutine, encodeRun } from '#/routines';
import { errorMessage } from '#/platform/errors';

/** Keys a legacy file kept besides the ones Wisp reads; the import keeps them. */
const extensions = Schema.Record(Schema.String, Schema.Unknown);

// zod's `safeExtend` kept the panel's checks, which hold with these fields added.
const savedPanel = panelContent.mapFields(
  (fields) => ({ ...fields, characterKey: Schema.NonEmptyString, updatedAt: Schema.Finite }),
  { unsafePreserveChecks: true },
);
const decodeSavedPanels = Schema.decodeUnknownEffect(Schema.Array(savedPanel));
/** `panels.json` as saved, so each panel keeps the keys the panel schema does not read. */
const decodeLegacyPanels = Schema.decodeUnknownEffect(Schema.Array(extensions));
export const productImportMarker = 'product-json-import-v1';
const LegacyMemory = Schema.StructWithRest(
  Schema.Struct({
    slot: MemorySlot,
    owner: Schema.NonEmptyString,
    entries: Schema.Array(StoredMemoryEntry),
  }),
  [extensions],
);
const decodeLegacyMemory = Schema.decodeUnknownEffect(LegacyMemory);
// Saved routines are strict and runs are not, so each list decodes on its own.
const decodeLegacyRoutines = Schema.decodeUnknownEffect(
  Schema.StructWithRest(
    Schema.Struct({ routines: Schema.Array(Schema.Unknown), runs: Schema.Array(Schema.Unknown) }),
    [extensions],
  ),
);
const decodeSavedRoutines = Schema.decodeUnknownEffect(
  Schema.Array(savedRoutine),
  rejectUnknownKeys,
);
// A run keeps the keys the run schema does not read.
const decodeRuns = Schema.decodeUnknownEffect(
  Schema.Array(Schema.StructWithRest(routineRun, [extensions])),
);
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

/** The legacy JSON could not be imported; the files and the database were left as they were. */
export class ProductImportError extends Schema.TaggedError<ProductImportError>()(
  'ProductImportError',
  { message: Schema.String },
) {}

/** Like Node's `readFile(file, 'utf8')`: a byte order mark stays in the text. */
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

const readProductFiles = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const sha256 = (contents: Uint8Array) => digest.digestHex(Digest.sha256, contents);
  const sources: { file: string; original: Uint8Array }[] = [];
  /** The file's JSON, or none when it does not exist. */
  const read = (file: string) =>
    fs.readFile(file).pipe(
      Effect.flatMap((original) => {
        sources.push({ file, original });
        return decodeJson(utf8.decode(original));
      }),
      Effect.asSome,
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeedNone),
    );
  const root = path.dirname(file);
  const legacyRoutines = yield* decodeLegacyRoutines(
    Option.getOrElse(yield* read(path.join(root, 'routines.json')), () => ({
      routines: [],
      runs: [],
    })),
  );
  const { routines: savedRoutines, runs: savedRuns, ...routineExtensions } = legacyRoutines;
  const routineData = {
    routines: yield* decodeSavedRoutines(savedRoutines),
    runs: yield* decodeRuns(savedRuns),
  };
  const panelData = yield* decodeLegacyPanels(
    Option.getOrElse(yield* read(path.join(root, 'panels.json')), () => []),
  );
  const validatedPanels = yield* decodeSavedPanels(panelData);
  // A panel keeps its keys and values as saved, in their order, with the
  // bindings and references the schema filled in, after them when it had
  // none. The first spreads set that key order; the decoded panel only gives
  // the value its type, and the saved one is spread over it again.
  const importedPanels = validatedPanels.map((panel, i) => {
    const filled = { bindings: panel.bindings, references: panel.references };
    return { ...panelData[i], ...filled, ...panel, ...panelData[i], ...filled };
  });
  const names = yield* fs
    .readDirectory(path.join(root, 'memory'))
    .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed([])));
  const memories: (typeof LegacyMemory.Type)[] = [];
  for (const name of [...names].sort().filter((name) => /^[a-f0-9]{64}\.json$/.test(name))) {
    const parsed = yield* decodeLegacyMemory(
      Option.getOrUndefined(yield* read(path.join(root, 'memory', name))),
    );
    const identity = new TextEncoder().encode(JSON.stringify([parsed.slot, parsed.owner]));
    if ((yield* sha256(identity)) + '.json' !== name) {
      return yield* new ProductImportError({
        message: 'Memory source identity does not match its filename',
      });
    }
    memories.push(parsed);
  }
  const hashed = yield* Effect.forEach(sources, ({ file, original }) =>
    Effect.map(sha256(original), (sha) => ({ file, original, sha })),
  );
  for (const { file, original, sha } of hashed) {
    yield* writeMigrationBackup(file.replace(/\.json$/, `.pre-sqlite-${sha}.json`), original);
  }
  return {
    routineRows: routineData.routines.map(encodeRoutine),
    runRows: routineData.runs.map(encodeRun),
    panelRows: importedPanels.map(encodePanel),
    memories,
    markerValue: JSON.stringify({
      sources: hashed.map(({ file, sha }) => ({ file: path.relative(root, file), sha256: sha })),
      routineExtensions,
    }),
  };
});

const hasDuplicates = (keys: readonly string[]) => new Set(keys).size !== keys.length;

const failed = (cause: unknown) =>
  Effect.fail(new ProductImportError({ message: errorMessage(cause) }));

/**
 * Imports all product domains and their completion marker in one SQLite write
 * transaction; answers whether it did, or found the marker of an earlier import.
 */
const importProductData = Effect.fn('ProductImport.import')(function* (file: string, db: SqlOrm) {
  const hasMarker = () =>
    db.select().from(metadata).where(eq(metadata.key, productImportMarker)).get();
  if (yield* hasMarker()) return false;

  const { routineRows, runRows, panelRows, memories, markerValue } = yield* readProductFiles(
    file,
  ).pipe(Effect.catchTag(['PlatformError', 'SchemaError'], failed));
  return yield* db.$client.withTransaction(
    Effect.gen(function* () {
      // Another process may have imported the files since the first check.
      if (yield* hasMarker()) return false;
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
      return true;
    }),
  );
});

/**
 * The one-time import of the routines, panels and memory that Wisp kept in
 * JSON files next to the database before SQLite, as a startup step: building
 * `layer` imports the files unless an earlier start left the completion
 * marker, so a repository that depends on it finds its tables imported.
 */
export class ProductImport extends Context.Service<
  ProductImport,
  {
    /** Whether this start imported the files; false when an earlier one had. */
    readonly importedNow: boolean;
  }
>()('@wisp/server/migrations/ProductImport') {}

/**
 * Runs the legacy import on the application database. A failure fails the
 * layer with a `ProductImportError` and leaves the files and the database as
 * they were, so the next start tries again.
 */
export const layer = Layer.effect(
  ProductImport,
  Effect.gen(function* () {
    const { db, file } = yield* SqlDatabase;
    const importedNow = yield* importProductData(file, db).pipe(
      Effect.catchTag(['SqlError', 'EffectDrizzleQueryError'], failed),
    );
    return ProductImport.of({ importedNow });
  }),
);

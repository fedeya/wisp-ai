import { access, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import { Effect, Layer, Option } from 'effect';
import type { FileSystem } from 'effect';
import type { SecureRandom } from 'effect/crypto';
import * as Sql from '@wisp/db/sql-database';
import * as Chats from '../chat/repo.ts';
import * as ProductImport from './product-json.ts';
import {
  copyDatabaseSnapshot,
  findApplicationDatabase,
  DATABASE_NAME,
} from '@wisp/db/application-file';

const storageServices = Layer.merge(NodeFileSystem.layer, NodeCrypto.layerSecureRandom);

/** Runs `@wisp/db`'s file helpers, which are on Effect, for this Promise-based import. */
const runStorage = <A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | SecureRandom.SecureRandom>,
) => Effect.runPromise(effect.pipe(Effect.provide(storageServices)));

/**
 * Prepares the imported database on one connection: the conversations copied
 * from `inheritInstanceId`'s installation drop their model sessions, then the
 * legacy JSON routines, panels and memory are imported.
 */
function prepareDatabase(file: string, inheritInstanceId: string | undefined) {
  const program = Effect.gen(function* () {
    if (inheritInstanceId !== undefined) {
      const store = yield* Chats.ChatRepository;
      const chats = yield* store.load;
      // Model histories start over; the visible conversations carry over.
      for (const chat of chats) {
        delete chat.agentSession;
      }
      yield* store.save(chats);
    }
    yield* (yield* ProductImport.ProductImport).run;
  });
  const storage = Layer.mergeAll(
    Chats.layer(inheritInstanceId === undefined ? {} : { inheritInstanceId }),
    ProductImport.layer,
  ).pipe(Layer.provide(Sql.layer(file)), Layer.provide([storageServices, NodeCrypto.layerDigest]));
  return runStorage(program.pipe(Effect.provide(storage)));
}

async function stopPreviousBridge(source: string) {
  let identity: { port?: number; token?: string };
  try {
    identity = JSON.parse(await readFile(path.join(source, 'runtime/desktop.json'), 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return;
    }
    throw error;
  }
  if (
    !Number.isInteger(identity.port) ||
    identity.port! < 1 ||
    identity.port! > 65535 ||
    typeof identity.token !== 'string'
  ) {
    return;
  }
  try {
    const response = await fetch('http://127.0.0.1:' + identity.port + '/stop', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + identity.token, 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      throw Error(
        'Close the previous Wisp application after its active reply finishes, then import again.',
      );
    }
    for (let attempt = 0; attempt < 50; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        await fetch('http://127.0.0.1:' + identity.port + '/status', {
          headers: { authorization: 'Bearer ' + identity.token },
          signal: AbortSignal.timeout(1000),
        });
      } catch {
        return;
      }
    }
    throw Error('The previous Wisp bridge is still stopping. Try again in a moment.');
  } catch (error) {
    if (error instanceof TypeError && /fetch failed/i.test(error.message)) {
      return;
    }
    throw error;
  }
}

async function clearEmptyWorkspace(destination: string) {
  const runtime = path.join(destination, 'runtime');
  const found = await runStorage(findApplicationDatabase(runtime));
  if (Option.isNone(found)) return;
  const existing = found.value;

  const secretFiles = await readdir(path.join(destination, 'secrets')).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });
  const database = new DatabaseSync(existing, { readOnly: true, timeout: 5000 });
  try {
    const saved = database
      .prepare(`
      SELECT EXISTS (
        SELECT 1 FROM chats
        UNION ALL SELECT 1 FROM routines
        UNION ALL SELECT 1 FROM routine_runs
        UNION ALL SELECT 1 FROM panels
        UNION ALL SELECT 1 FROM memory_entries
      ) AS present
    `)
      .get();
    if (saved?.present || secretFiles.length) {
      throw Error('This installation already has saved data; no data was overwritten.');
    }
  } finally {
    database.close();
  }

  // Starting the desktop creates these files even before the first setup.
  // Recreate the empty database so legacy JSON can be imported on a clean schema.
  await rm(existing);
  await rm(path.join(runtime, 'chatgpt-host.json'), { force: true });
}

export async function migrateDesktop(
  source: string,
  destination: string,
  localAppData = process.env.LOCALAPPDATA,
) {
  source = path.resolve(source);
  destination = path.resolve(destination);
  if (source === destination) {
    throw Error('Choose the previous Wisp installation folder.');
  }
  try {
    await access(path.join(destination, 'config.local.json'));
    throw Error('This installation is already configured; no data was overwritten.');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const config = JSON.parse(await readFile(path.join(source, 'config.local.json'), 'utf8'));
  if (typeof config.wow !== 'string') {
    throw Error('This folder does not contain a Wisp installation.');
  }
  await stopPreviousBridge(source);
  await mkdir(path.join(destination, 'runtime'), { recursive: true });
  // Use SQLite's snapshot API so committed WAL pages are included as well.
  const databaseFile = path.join(destination, 'runtime', DATABASE_NAME);
  const sourceDatabase = Option.getOrUndefined(
    await runStorage(findApplicationDatabase(path.join(source, 'runtime'))),
  );
  await clearEmptyWorkspace(destination);
  if (sourceDatabase) {
    await runStorage(copyDatabaseSnapshot(sourceDatabase, databaseFile));
  }
  const allowed = [
    'chats.json',
    'memory',
    'mcp.json',
    'panels.json',
    'routines.json',
    'suggestions.json',
    'capabilities.json',
    'advice-history.json',
    'chatgpt-host.json',
  ];
  for (const name of allowed) {
    try {
      await cp(path.join(source, 'runtime', name), path.join(destination, 'runtime', name), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  if (!sourceDatabase) {
    const chatsFile = path.join(destination, 'runtime/chats.json');
    try {
      const chats = JSON.parse(await readFile(chatsFile, 'utf8'));
      if (!Array.isArray(chats)) {
        throw Error('Invalid conversation history.');
      }
      for (const chat of chats) {
        if (chat && typeof chat === 'object') {
          // Model histories start over; the visible conversations carry over.
          delete chat.eveId;
          delete chat.agentSession;
          if (chat.status === 'working') {
            chat.status = 'interrupted';
          }
        }
      }
      await writeFile(chatsFile, JSON.stringify(chats, null, 2));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
  // The copied database is authoritative when both formats are present.
  await prepareDatabase(
    databaseFile,
    sourceDatabase ? Chats.conversationInstanceId(path.join(source, 'runtime')) : undefined,
  );
  if (localAppData) {
    const hash = createHash('sha256').update(source).digest('hex');
    const secrets = path.join(localAppData, 'WispAI', 'Secrets', hash);
    let entries: string[] = [];
    try {
      entries = await readdir(secrets);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
    await mkdir(path.join(destination, 'secrets'), { recursive: true });
    for (const name of entries.filter((name) => /^[a-f0-9]{64}\.bin$/.test(name))) {
      await cp(path.join(secrets, name), path.join(destination, 'secrets', name), {
        force: false,
        errorOnExist: true,
      });
    }
  }
  // Commit configuration last: a failed import never starts a partially migrated account.
  await writeFile(
    path.join(destination, 'config.local.json'),
    JSON.stringify({ wow: config.wow, model: config.model || '' }, null, 2),
    { flag: 'wx' },
  );
}

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, cp, access, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { Effect, Option, Schema } from 'effect';
import {
  SLOT_COUNT,
  BIT_COUNT,
  addonHelperTocs,
  initialAddonPayload,
} from '@wisp/protocol/addon-helpers';
import { migrateGameSaves, retireLegacyAddons } from '../src/migrations/addon-rename.ts';
import * as AppConfig from '#/platform/config';
import { addonVersionFromToc } from '../src/game/addon-version.ts';
const decodeSavedConfig = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const { paths } = await Effect.runPromise(
  AppConfig.AppConfig.useSync((config) => config).pipe(Effect.provide(AppConfig.layer)),
);
const root = paths.root;
await mkdir(paths.runtime, { recursive: true });
const wow = process.argv[2];
if (!wow) {
  throw Error('Choose the WoW client folder.');
}
await access(path.join(wow, 'Wow.exe'));
const addons = path.join(wow, 'Interface', 'AddOns');
await mkdir(addons, { recursive: true });
await Effect.runPromise(migrateGameSaves(wow).pipe(Effect.provide(NodeServices.layer)));
const source = path.join(root, 'addon', 'WispAI');
const toc = await readFile(path.join(source, 'WispAI.toc'), 'utf8');
const addonVersion = addonVersionFromToc(toc);
const payloadDir = path.join(addons, 'WispAI_Payload');
await mkdir(payloadDir, { recursive: true });
const payloadFile = path.join(payloadDir, 'Payload.lua');
const payloadTemporary = payloadFile + '.' + randomUUID() + '.tmp';
try {
  await writeFile(payloadTemporary, initialAddonPayload);
  // The game may load the payload during installation. Publish it in one rename.
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(payloadTemporary, payloadFile);
      break;
    } catch (error) {
      if (attempt >= 5) {
        throw error;
      }
      await delay(30);
    }
  }
} catch (error) {
  await rm(payloadTemporary, { force: true }).catch(() => {});
  throw error;
}
for (const helper of addonHelperTocs(addonVersion)) {
  const directory = path.join(addons, helper.name);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${helper.name}.toc`), helper.toc);
}
// Complete the helpers before Desktop can see the new main addon on disk.
await cp(source, path.join(addons, 'WispAI'), { recursive: true });
if (!process.argv.slice(3).includes('--skip-config')) {
  const saved = await readFile(paths.config, 'utf8').catch(() => '');
  const config = { ...Option.getOrElse(decodeSavedConfig(saved), () => ({})), wow };
  await writeFile(paths.config, JSON.stringify(config, null, 2) + '\n');
}
const retired = await Effect.runPromise(
  retireLegacyAddons(wow).pipe(Effect.provide(NodeServices.layer)),
);
if (retired.count) {
  console.log('Previous addon installation backed up to ' + retired.backup);
}
console.log(
  `Wisp installed in ${addons}. ${SLOT_COUNT} channels, ${BIT_COUNT} bits. Restart WoW to discover the new files.`,
);

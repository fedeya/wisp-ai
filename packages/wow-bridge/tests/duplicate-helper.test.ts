import * as NodePath from '@effect/platform-node/NodePath';
import { describe, expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer, Path, Result, Stream } from 'effect';
import { systemError } from 'effect/PlatformError';
import type { PlatformError } from 'effect/PlatformError';
import { TestClock } from 'effect/testing';
import * as AddonFiles from '../src/addon-files.ts';
import { DiskConnection } from '../src/connection.ts';
import {
  DOWNLINK_HELPERS,
  COMPACT_DOWNLINK_KIND,
  UPLINK_HELPERS,
  UPLINK_KIND,
  encodeMessage,
  replaceUplink,
} from '../src/wire/mailbox.ts';
import { downlinkOf, frameOf } from './mailbox-fixture.ts';
import { captureLogs } from './log-fixture.ts';

const UNWRITABLE_EVENT = 'transport.addons_unwritable';
const HELPER_LINE = `${DOWNLINK_HELPERS[0]}: enabled`;

/** The AddOns.txt the addon expects: every helper present, with other addons around them. */
const validFile = [
  'Other: disabled',
  ...[...DOWNLINK_HELPERS, ...UPLINK_HELPERS].map((name) => `${name}: enabled`),
  'Tail: enabled',
].join('\r\n');

/** The same file after something listed the first downlink helper a second time. */
const duplicated = (text: string) => `${text}\r\n${HELPER_LINE}`;

const hello = {
  type: 'hello',
  session: 'v2',
  seq: 1,
  at: 1,
  transportVersion: 2,
  mailboxVersion: 1,
  compactAck: true,
  bulkAvailable: false,
};

const missing = (method: string, pathOrDescriptor: string) =>
  systemError({ _tag: 'NotFound', module: 'FileSystem', method, pathOrDescriptor });

/** A file system in memory, so every wait in the transport is a TestClock wait. */
function memoryFiles(directory: string, name: string, initial: string) {
  const path = Path.Path.use((path) => Effect.succeed(path));
  return Effect.gen(function* () {
    const { join } = yield* path;
    const file = join(directory, 'WTF', 'Account', 'account', name);
    const contents = new Map([[file, initial]]);
    const layer = FileSystem.layerNoop({
      readFileString: (target) => {
        const text = contents.get(target);
        return text === undefined
          ? Effect.fail(missing('readFileString', target))
          : Effect.succeed(text);
      },
      writeFileString: (target, text) => Effect.sync(() => void contents.set(target, text)),
      rename: (from, to) =>
        Effect.suspend((): Effect.Effect<void, PlatformError> => {
          const text = contents.get(from);
          if (text === undefined) return Effect.fail(missing('rename', from));
          contents.delete(from);
          contents.set(to, text);
          return Effect.void;
        }),
      remove: (target) => Effect.sync(() => void contents.delete(target)),
      makeDirectory: () => Effect.void,
      readDirectoryEntries: (target) => {
        if (target === join(directory, 'WTF', 'Account')) {
          return Effect.succeed([{ name: 'account', type: 'Directory' as const }]);
        }
        if (target === join(directory, 'WTF', 'Account', 'account')) {
          return Effect.succeed([{ name, type: 'File' as const }]);
        }
        return Effect.fail(missing('readDirectoryEntries', target));
      },
      watch: () => Stream.never,
    });
    return {
      file,
      layer,
      read: () => contents.get(file) ?? '',
      write: (text: string) => void contents.set(file, text),
    };
  }).pipe(Effect.provide(NodePath.layer));
}

/** Opens a connection to a game folder whose AddOns.txt holds `initial`, with the loops running. */
const open = Effect.fnUntraced(function* (initial: string) {
  const files = yield* memoryFiles('wow', 'AddOns.txt', initial);
  const logs = captureLogs();
  const bridge = yield* DiskConnection.make('wow', () => {}).pipe(
    Effect.provide(Layer.mergeAll(files.layer, NodePath.layer, logs.layer)),
  );
  yield* bridge.start();
  // The game announces itself: the transport adopts this window.
  for (const frame of Result.getOrThrow(
    encodeMessage(Buffer.from(JSON.stringify(hello)), UPLINK_KIND, 77),
  )) {
    files.write(Result.getOrThrow(replaceUplink(files.read(), frame)));
    yield* bridge.read(files.file, false).pipe(Effect.provide(logs.layer));
  }
  // The game's last uplink write is no longer recent, so a reply goes out at once.
  yield* TestClock.adjust(1000);
  return {
    bridge,
    files,
    logs,
    duplicates: () => logs.entries(UNWRITABLE_EVENT),
    /** Let the 150 ms control loop and the one-second poll run for `ms`. */
    run: (ms: number) => TestClock.adjust(ms),
  };
});

const REPAIRED_EVENT = 'transport.addons_repaired';
const HELPER_NAME = DOWNLINK_HELPERS[0];

const linesOf = (text: string) => text.split('\r\n');
const listing = (text: string) =>
  linesOf(text).filter((line) => line.startsWith(`${HELPER_NAME}:`));

describe('an AddOns.txt that lists a Wisp helper twice', () => {
  it.effect(
    'drops the later copy when it writes the pending reply and keeps every other line',
    () =>
      Effect.gen(function* () {
        const game = yield* open(validFile);
        yield* game.bridge.publish({ rev: 1, session: 'v2', connected: true, text: 'reply' });
        const reply = downlinkOf(game.files.read());

        // The game saves the file again: the reply is gone, the first helper is listed a
        // second time with another state, and two lines of other addons repeat as well.
        game.files.write(
          [validFile, `${HELPER_NAME}: disabled`, 'Other: disabled', 'Tail: enabled'].join('\r\n'),
        );
        yield* game.run(3000);

        const written = game.files.read();
        expect(downlinkOf(written).equals(reply)).toBe(true);
        // The first copy stays where it was, so it keeps the position WoW wrote it in.
        expect(listing(written)).toHaveLength(1);
        expect(linesOf(written)[1]).toMatch(`${HELPER_NAME}:`);
        // Repeated lines that are not Wisp's helpers are untouched.
        expect(linesOf(written).slice(-2)).toStrictEqual(['Other: disabled', 'Tail: enabled']);
        expect(linesOf(written).filter((line) => line === 'Other: disabled')).toHaveLength(2);
        // Nothing is left to warn about, and the repair is reported once.
        expect(game.duplicates()).toStrictEqual([]);
        expect(game.logs.entries(REPAIRED_EVENT)).toStrictEqual([
          { file: game.files.file, removed: [HELPER_NAME] },
        ]);
        expect(game.logs.entries('transport.failed')).toStrictEqual([]);
      }),
  );

  it.effect('repairs the file when a publish finds it duplicated', () =>
    Effect.gen(function* () {
      const game = yield* open(validFile);
      game.files.write(duplicated(validFile));

      yield* game.bridge.publish({ rev: 1, session: 'v2', connected: true, text: 'reply' });
      yield* game.run(1000);

      const written = game.files.read();
      expect(frameOf(downlinkOf(written)).kind).toBe(COMPACT_DOWNLINK_KIND);
      expect(listing(written)).toHaveLength(1);
      expect(game.duplicates()).toStrictEqual([]);
    }),
  );

  it.effect('reports nothing when the file lists no helper twice', () =>
    Effect.gen(function* () {
      const game = yield* open(validFile);
      yield* game.bridge.publish({ rev: 1, session: 'v2', connected: true, text: 'reply' });
      yield* game.run(1000);

      expect(frameOf(downlinkOf(game.files.read())).kind).toBe(COMPACT_DOWNLINK_KIND);
      expect(game.logs.entries(REPAIRED_EVENT)).toStrictEqual([]);
      expect(game.duplicates()).toStrictEqual([]);
    }),
  );
});

describe('AddonFiles.writeControl', () => {
  it.effect('still fails with a MailboxError for a frame of the wrong size', () =>
    Effect.gen(function* () {
      const files = yield* memoryFiles('wow', 'AddOns.txt', validFile);
      const addonFiles = yield* AddonFiles.make('wow').pipe(
        Effect.provide(Layer.mergeAll(files.layer, NodePath.layer)),
      );
      const error = yield* addonFiles
        .writeControl(files.file, Buffer.alloc(47), () => true)
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: 'MailboxError',
        message: 'Wrong Wisp mailbox frame size',
      });
      expect(files.read()).toBe(validFile);
    }),
  );
});

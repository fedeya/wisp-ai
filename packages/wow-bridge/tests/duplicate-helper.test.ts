import * as NodePath from '@effect/platform-node/NodePath';
import { describe, expect, it } from '@effect/vitest';
import { Effect, FileSystem, Layer, Path, Result, Stream } from 'effect';
import { systemError } from 'effect/PlatformError';
import type { PlatformError } from 'effect/PlatformError';
import { TestClock } from 'effect/testing';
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

describe('an AddOns.txt that lists a Wisp helper twice', () => {
  it.effect('keeps the loops polling and writes the pending reply once the file is fixed', () =>
    Effect.gen(function* () {
      const game = yield* open(validFile);
      yield* game.bridge.publish({ rev: 1, session: 'v2', connected: true, text: 'reply' });
      const reply = downlinkOf(game.files.read());

      // The game saves the file again: the reply is gone and a helper is listed twice.
      const saved = duplicated(validFile);
      game.files.write(saved);
      yield* game.run(3000);

      expect(game.files.read(), 'a file Wisp cannot read is left alone').toBe(saved);
      expect(game.duplicates(), 'the duplicate is reported once, not on every tick').toHaveLength(
        1,
      );
      expect(game.duplicates()[0]).toMatchObject({ error: 'Duplicate Wisp mailbox helper' });
      expect(game.logs.entries('transport.failed')).toStrictEqual([]);

      // The player removes the second line. Nothing restarts: the loops repair it.
      game.files.write(validFile);
      yield* game.run(1000);

      expect(downlinkOf(game.files.read()).equals(reply)).toBe(true);
      expect(game.duplicates()).toHaveLength(1);
    }),
  );

  it.effect('does not fail a publish that finds the file duplicated', () =>
    Effect.gen(function* () {
      const game = yield* open(validFile);
      const saved = duplicated(validFile);
      game.files.write(saved);

      yield* game.bridge.publish({ rev: 1, session: 'v2', connected: true, text: 'reply' });
      yield* game.run(1000);
      expect(game.files.read()).toBe(saved);
      expect(game.duplicates()).toHaveLength(1);

      game.files.write(validFile);
      yield* game.run(1000);
      expect(frameOf(downlinkOf(game.files.read())).kind).toBe(COMPACT_DOWNLINK_KIND);
    }),
  );
});

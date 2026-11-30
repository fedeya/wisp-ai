import { assert, describe, it } from '@effect/vitest';
import * as NodeCrypto from '@effect/platform-node/NodeCrypto';
import {
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Queue,
  Ref,
  Stream,
} from 'effect';
import * as PlatformError from 'effect/PlatformError';
import { TestClock } from 'effect/testing';
import { defaultCapabilities, toolFeatures } from '@wisp/protocol/capabilities';
import * as Capabilities from '#/capabilities';
import { featuresAt } from './fixture.ts';

const report = {
  version: '0.2',
  questie: { status: 'partial', npcs: true, trainers: false, services: false, version: '4' },
  polestar: { status: 'ready' },
};

/**
 * Integration state over the default catalog, on a file system that keeps
 * the agent's file in `published`, with each write in order.
 */
const services = Effect.gen(function* () {
  const published = yield* Ref.make<readonly string[]>([]);
  /** Each write of the agent's file as it ends: its content, or nothing when it failed. */
  const writes = yield* Queue.unbounded<Option.Option<string>>();
  const failNext = yield* Ref.make(false);
  const fileSystem = FileSystem.layerNoop({
    makeDirectory: () => Effect.void,
    remove: () => Effect.void,
    rename: () => Effect.void,
    writeFileString: (path, data) =>
      Effect.gen(function* () {
        if (yield* Ref.getAndSet(failNext, false)) {
          yield* Queue.offer(writes, Option.none());
          return yield* PlatformError.systemError({
            _tag: 'Unknown',
            module: 'FileSystem',
            method: 'writeFile',
            pathOrDescriptor: path,
            cause: new Error('ENOSPC: no space left on device'),
          });
        }
        yield* Ref.update(published, (all) => [...all, data]);
        yield* Queue.offer(writes, Option.some(data));
      }),
  });
  const context = yield* Layer.build(
    Capabilities.integrationsLayer.pipe(
      Layer.provideMerge(
        Capabilities.settingsLayerWith({
          file: 'capabilities.json',
          agentFile: 'agent-capabilities.json',
          catalog: defaultCapabilities(),
          toolFlags: toolFeatures,
        }),
      ),
      Layer.provide(featuresAt(Effect.succeed({}))),
      Layer.provide([fileSystem, Path.layer, NodeCrypto.layerSecureRandom]),
    ),
  );
  return {
    capabilities: Context.get(context, Capabilities.CapabilitySettings),
    integrations: Context.get(context, Capabilities.IntegrationState),
    published,
    writes,
    failNext,
  };
});

const availability = (views: readonly { readonly id: string; readonly status: string }[]) =>
  Object.fromEntries(views.map((view) => [view.id, view.status]));

/** When each change of the capabilities was announced, from now on. */
const announced = (capabilities: Capabilities.CapabilitySettings['Service']) =>
  Effect.gen(function* () {
    const changes = yield* Queue.unbounded<number>();
    yield* capabilities.changes.pipe(
      Stream.runForEach(() =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => Queue.offer(changes, now)),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    return changes;
  });

describe('IntegrationState', () => {
  it.effect('starts waiting for the game', () =>
    Effect.gen(function* () {
      const { capabilities } = yield* services;
      assert.isFalse(yield* capabilities.enabled('tool:query_character'));
      assert.include(availability(yield* capabilities.snapshot), {
        'core:wow': 'waiting',
        'integration:questie': 'waiting',
        'tool:find_npc_locations': 'waiting',
        'integration:polestar': 'waiting',
        'tool:create_guide': 'waiting',
      });
    }),
  );

  it.effect('records what a report makes available and ignores one that does not decode', () =>
    Effect.gen(function* () {
      const { capabilities, integrations } = yield* services;
      assert.isTrue(yield* integrations.receive(report));
      assert.isTrue(yield* capabilities.enabled('tool:query_character'));
      assert.isTrue(yield* capabilities.enabled('tool:find_npc_locations'));
      assert.isFalse(yield* capabilities.enabled('tool:get_quest'), 'quests were not reported');
      assert.isFalse(yield* capabilities.enabled('tool:create_guide'), 'guides default to off');
      const questie = (yield* capabilities.snapshot).find(
        (view) => view.id === 'integration:questie',
      );
      assert.deepInclude(questie, {
        available: true,
        status: 'partial',
        version: '4',
        reason: 'Some quest or location data is unavailable. See the tools below.',
      });
      for (const value of [
        { arbitrary: true },
        { ...report, version: 'v'.repeat(81) },
        undefined,
      ]) {
        assert.isFalse(yield* integrations.receive(value));
      }
      assert.isTrue(yield* capabilities.enabled('tool:find_npc_locations'));
      assert.deepStrictEqual(
        Option.map(yield* integrations.report, ({ version }) => version),
        Option.some('0.2'),
      );
    }),
  );

  it.effect('stops counting a report after three minutes, and forgets it on reset', () =>
    Effect.gen(function* () {
      const { capabilities, integrations } = yield* services;
      yield* integrations.receive(report);
      yield* TestClock.adjust('179999 millis');
      yield* integrations.refresh;
      assert.isTrue(yield* capabilities.enabled('tool:query_character'));
      yield* TestClock.adjust('1 millis');
      yield* integrations.refresh;
      assert.isFalse(yield* capabilities.enabled('tool:query_character'));
      assert.isTrue(Option.isSome(yield* integrations.report), 'the report is kept');

      yield* integrations.receive(report);
      assert.isTrue(yield* capabilities.enabled('tool:query_character'));
      yield* integrations.reset;
      assert.isFalse(yield* capabilities.enabled('tool:query_character'));
      assert.isTrue(Option.isNone(yield* integrations.report));
    }),
  );

  describe('health checks', () => {
    it.effect('every 30 seconds, notice a report that stopped counting', () =>
      Effect.gen(function* () {
        const { capabilities, integrations, published, writes } = yield* services;
        yield* integrations.receive(report);
        yield* capabilities.publish;
        yield* Queue.clear(writes);
        const before = (yield* Ref.get(published)).length;
        const changes = yield* announced(capabilities);
        // The report counts at 30 s to 150 s and has stopped at 180 s.
        yield* TestClock.adjust('179 seconds');
        assert.strictEqual(yield* Queue.size(changes), 0);
        assert.isTrue(yield* capabilities.enabled('tool:query_character'));
        yield* TestClock.adjust('1 second');
        assert.strictEqual(yield* Queue.take(changes), 180_000);
        assert.isFalse(yield* capabilities.enabled('tool:query_character'));
        // The capabilities write the agent's file on their own.
        assert.include(
          Option.getOrElse(yield* Queue.take(writes), () => ''),
          '"core:wow": false',
        );
        assert.strictEqual((yield* Ref.get(published)).length, before + 1);

        // Nothing changes after that, so nothing more is announced or written.
        yield* TestClock.adjust('5 minutes');
        assert.strictEqual(yield* Queue.size(changes), 0);
        assert.strictEqual((yield* Ref.get(published)).length, before + 1);
      }),
    );

    it.effect('run first 30 seconds after the integration state is built', () =>
      Effect.gen(function* () {
        const { capabilities, integrations } = yield* services;
        yield* integrations.receive(report);
        const changes = yield* announced(capabilities);
        // The report stopped counting at 180 s, and the check after it noticed.
        yield* TestClock.adjust('179 seconds');
        assert.isTrue(yield* capabilities.enabled('tool:query_character'));
        yield* TestClock.adjust('1 second');
        assert.strictEqual(yield* Queue.take(changes), 180_000);
        assert.isFalse(yield* capabilities.enabled('tool:query_character'));
      }),
    );

    it.effect('announce nothing while the report says what it said', () =>
      Effect.gen(function* () {
        const { capabilities, integrations } = yield* services;
        yield* integrations.receive(report);
        const changes = yield* announced(capabilities);
        // Each packet carries the report again; only a different one is a change.
        for (let i = 0; i < 5; i++) {
          yield* TestClock.adjust('20 seconds');
          yield* integrations.receive(report);
        }
        assert.strictEqual(yield* Queue.size(changes), 0);
        yield* integrations.receive({ ...report, version: '0.3' });
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Queue.size(changes), 1);
        yield* integrations.reset;
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Queue.size(changes), 2);
      }),
    );

    it.effect('leave a write of the agent file that failed to the next change', () =>
      Effect.gen(function* () {
        const { capabilities, integrations, writes, failNext } = yield* services;
        // What the integration state recorded before the game connected.
        yield* capabilities.publish;
        yield* Queue.clear(writes);
        yield* Ref.set(failNext, true);
        yield* integrations.receive(report);
        assert.isTrue(Option.isNone(yield* Queue.take(writes)));
        yield* integrations.receive({ ...report, version: '0.3' });
        assert.include(
          Option.getOrElse(yield* Queue.take(writes), () => ''),
          '"core:wow": true',
        );
      }),
    );
  });
});

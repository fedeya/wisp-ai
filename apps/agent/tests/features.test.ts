import { expect, it } from '@effect/vitest';
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import * as NodePath from '@effect/platform-node/NodePath';
import * as AgentConfig from '../src/host/agent-config.ts';
import { setAgentHost } from '../src/host/agent-host.ts';
import * as Capabilities from '../src/host/capabilities.ts';

const platform = Layer.merge(NodeFileSystem.layer, NodePath.layer);

/** Writes `content` to a file in a temporary directory removed with the test's scope. */
const capabilities = Effect.fn('capabilities')(function* (
  content: unknown,
  name: string = 'agent-capabilities.json',
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'wisp-agent-features-' });
  const file = path.join(directory, name);
  yield* fs.writeFileString(file, JSON.stringify(content));
  return file;
});
// The registry may be empty; these tests use flags the bridge could publish.
const flag = (name: string) => name as never;
/** A flag as the agent reads it with `WOW_CAPABILITIES_FILE` set to `file`. */
const featureEnabled = (name: string, file?: string) =>
  Effect.flatMap(Capabilities.Service, (settings) => settings.featureEnabled(flag(name))).pipe(
    Effect.provide(Capabilities.layer),
    Effect.provide(AgentConfig.layer),
    Effect.provide(
      Layer.merge(
        NodeFileSystem.layer,
        ConfigProvider.layer(
          ConfigProvider.fromUnknown(file === undefined ? {} : { WOW_CAPABILITIES_FILE: file }),
        ),
      ),
    ),
  );

it.effect('feature flags come from the file the bridge publishes', () =>
  Effect.gen(function* () {
    const file = yield* capabilities({
      enabled: {},
      features: { new_panel: true, dev_only: false },
    });
    expect(yield* featureEnabled('new_panel', file)).toBe(true);
    expect(yield* featureEnabled('dev_only', file)).toBe(false);
    expect(yield* featureEnabled('missing', file)).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect('every flag is off without a published file or features', () =>
  Effect.gen(function* () {
    expect(yield* featureEnabled('new_panel')).toBe(false);
    expect(yield* featureEnabled('new_panel', '')).toBe(false);
    expect(yield* featureEnabled('new_panel', yield* capabilities({ enabled: {} }))).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

it.effect("the host's capability file takes precedence over the environment's", () =>
  Effect.gen(function* () {
    const environment = yield* capabilities({ enabled: {}, features: { new_panel: false } });
    const host = yield* capabilities({ enabled: {}, features: { new_panel: true } }, 'host.json');
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        setAgentHost({ origin: 'http://127.0.0.1:1', token: 'test-token', capabilitiesFile: host }),
      ),
      () => Effect.sync(() => setAgentHost(undefined)),
    );
    expect(yield* featureEnabled('new_panel', environment)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(platform)),
);

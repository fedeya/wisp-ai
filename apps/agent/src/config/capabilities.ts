// @effect-migrated
import type { FeatureFlag } from '@wisp/protocol/features';
import { Context, Effect, FileSystem, Layer, Schema } from 'effect';
import { HostError } from '../contract/errors.ts';
import { AgentConfig } from './agent-config.ts';
import { readSettings } from './read-settings.ts';

/** Pure queries over the capability switches from one read. */
export interface CapabilitySnapshot {
  readonly enabled: (id: string, defaultEnabled?: boolean) => boolean;
  readonly disabledMcpTools: (connection: string) => string[];
}

function snapshot(flags: Readonly<Partial<Record<string, boolean>>>): CapabilitySnapshot {
  return {
    enabled(id, defaultEnabled = true) {
      const value = flags[id];
      return typeof value === 'boolean' ? value : defaultEnabled;
    },
    disabledMcpTools(connection) {
      const prefix = 'mcp_tool:' + connection + ':';
      return Object.entries(flags)
        .filter(([id, enabled]) => enabled === false && id.startsWith(prefix))
        .map(([id]) => id.slice(prefix.length));
    },
  };
}

const hasCapabilityFlags = Schema.is(
  Schema.Struct({ enabled: Schema.Record(Schema.String, Schema.Boolean) }),
);
const hasFeatureFlags = Schema.is(
  Schema.Struct({ features: Schema.Record(Schema.String, Schema.Unknown) }),
);

/** The settings published by the bridge. Reads see updates without restarting the agent. */
export class Service extends Context.Service<
  Service,
  {
    readonly read: Effect.Effect<CapabilitySnapshot, HostError>;
    /**
     * Whether the bridge published `flag` as on. Callers name a registered flag;
     * a test names one of its own with an explicit type argument.
     */
    readonly featureEnabled: <Flag extends string = FeatureFlag>(
      flag: NoInfer<Flag>,
    ) => Effect.Effect<boolean, HostError>;
  }
>()('@wisp/agent/AgentCapabilities') {}

const make = Effect.fnUntraced(function* (file: () => string | undefined) {
  const fs = yield* FileSystem.FileSystem;
  const document = readSettings(fs, file);

  const read = Effect.gen(function* () {
    const data = yield* document;
    if (data === undefined) return snapshot({});
    if (!hasCapabilityFlags(data)) {
      return yield* new HostError({
        cause: new Error('Invalid capability settings; the file was preserved'),
      });
    }
    return snapshot(data.enabled);
  });

  return Service.of({
    read,
    featureEnabled: (flag) =>
      Effect.map(document, (data) => hasFeatureFlags(data) && data.features[flag] === true),
  });
});

/** Reads the file `file` returns; it is asked again on every read. */
export function layerFromFile(file: () => string | undefined) {
  return Layer.effect(Service, make(file));
}

/** Reads the file `AgentConfig` names, for a host that names none with `layerFromFile`. */
export const layer = Layer.effect(
  Service,
  Effect.flatMap(AgentConfig, ({ capabilitiesFile }) => make(() => capabilitiesFile)),
);

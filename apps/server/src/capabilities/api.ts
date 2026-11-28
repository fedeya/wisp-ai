// @effect-migrated
import { Effect } from 'effect';
import { HttpApiBuilder } from 'effect/http-api';
import { DesktopApi } from '@wisp/protocol/desktop-api';
import { refused } from '../errors.ts';
import { SnapshotPublisher } from '../game/snapshot-publisher.ts';
import { McpCapabilities } from '../integrations/mcp/mcp-capabilities.ts';

/** The Desktop API's capability switches; the addon shows them on its next snapshot. */
export const capabilityHandlers = HttpApiBuilder.group(
  DesktopApi,
  'integrations',
  Effect.fnUntraced(function* (handlers) {
    const mcpCapabilities = yield* McpCapabilities;
    const snapshot = yield* SnapshotPublisher;
    return handlers.handleAll({
      set: ({ payload: { id, enabled } }) =>
        mcpCapabilities
          .setCapability(id, enabled)
          .pipe(
            Effect.andThen(snapshot.invalidate),
            Effect.as({ ok: true } as const),
            Effect.mapError(refused),
          ),
    });
  }),
);

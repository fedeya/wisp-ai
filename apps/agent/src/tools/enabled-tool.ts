// @effect-migrated
import type { ToolName } from '@wisp/protocol/capabilities';
import type { Tool } from './tool.ts';
import type { CapabilitySnapshot } from '../config/capabilities.ts';
/**
 * Offers a tool while its capability is on. A tool in `toolFeatures` is also
 * off while its feature flag is, because the bridge publishes it as disabled.
 * Only a tool `toolDescriptions` registers has a capability, so `name` is one
 * of its names.
 */
export function enabledTool<R>(name: ToolName, tool: Tool<R>): Tool<R> {
  return { ...tool, capability: 'tool:' + name };
}

/** Whether the model may see a tool now: its capability, if any, is on. */
export function toolOffered(
  tool: { readonly capability?: string | undefined },
  capabilities: CapabilitySnapshot,
) {
  return !tool.capability || capabilities.enabled(tool.capability);
}

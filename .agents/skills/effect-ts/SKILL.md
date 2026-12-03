---
name: effect-ts
description: Use when writing, refactoring, reviewing, or testing Effect v4 code in Wisp, or when setting up Effect. Covers services and layers, typed errors, runtime boundaries, cancellation, and scoped resources.
---

# Effect in Wisp

## Sources of truth

1. Before writing Effect code, read `node_modules/effect/AGENTS.md` completely
   and follow the linked examples relevant to the task. For APIs the guide
   doesn't cover, inspect `node_modules/effect/src` at the installed version.
2. Read the Effect conventions in the root [`AGENTS.md`](../../../AGENTS.md#effect-conventions),
   the folder rules in [`docs/architecture.md`](../../../docs/architecture.md)
   and the closest implementation in Wisp. Use the installed library for API
   behavior and Wisp's code and guide for local conventions.
3. If dependencies are missing, run `pnpm install --frozen-lockfile`. Wisp
   already pins Effect in the root and in the workspaces that use it. Keep
   those versions aligned, and declare Effect in each workspace that imports it.

## Use the Effect equivalent

| Instead of                           | Use                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `zod`                                | `Schema`, `Schema.TaggedError`, brands; `effect/StandardSchema` where the AI SDK takes one |
| Hono, `@hono/node-server`            | `HttpApi` (contract in `@wisp/protocol`), `HttpApiBuilder`, `NodeHttpServer`               |
| `fetch`                              | `HttpClient` with `retryTransient` and Schema-decoded bodies; `HttpApiClient` in Desktop   |
| `node:fs`, `JSON.parse`              | `FileSystem`, `Path`, `Schema.fromJsonString`                                              |
| `node:child_process`                 | `ChildProcess` (`effect/process`)                                                          |
| `process.env`                        | `Config`; tests use `ConfigProvider`                                                       |
| `setTimeout`, `setInterval`          | `Schedule`, `Effect.sleep`, `Effect.timeout`, fibers forked in the owning layer's scope    |
| Mutable state and change callbacks   | `SubscriptionRef`, `PubSub`, `Stream`                                                      |
| Shutdown and readiness flags         | The scope's finalizers, `Latch`                                                            |
| Hand-rolled fibers, locks and caches | `FiberHandle`, `FiberMap`, `Semaphore`, `Cache`, `Effect.cachedWithTTL`                    |
| `jose`, `randomBytes`                | `effect/jose`, `effect/crypto`                                                             |
| API keys and tokens as `string`      | `Redacted`                                                                                 |
| `Date.now()`                         | `Clock`, `DateTime`                                                                        |
| `process.argv` in scripts            | `effect/cli`                                                                               |
| `Effect.run*` in a desktop component | `useDesktopRun`, which hands the Effect to the desktop store's runtime                     |
| Plain Vitest                         | `@effect/vitest`, `TestClock`                                                              |

Some libraries have no Effect equivalent and stay, behind thin Effect services
or adapters: the AI SDK and its providers, `@modelcontextprotocol/sdk`, Drizzle
(on `@effect/sql-sqlite-node`), PostHog, OpenFeature, impit, linkedom,
turndown, marked and fengari. `apps/web` (Next.js), the Rust host and the Lua
addon are not Effect code.

## Pick a local example

- **Service and layer:** [`capabilities.ts`](../../../apps/agent/src/config/capabilities.ts)
  exports the `Service` tag and a separate `layerFromFile`. The
  [server's turns layer](../../../apps/server/src/turns/engine.ts) selects that implementation
  and supplies `NodeFileSystem.layer`.
- **SDK callback:** the [turn toolbox](../../../apps/agent/src/execution/turn-toolbox.ts)
  captures the Effect context before running MCP operations from Promise-based
  tool callbacks.
- **Resource lifetime:** [`McpConnection.Service.open`](../../../apps/agent/src/integrations/mcp/connection.ts)
  registers the SDK client's release in the caller's scope before connecting,
  and passes the fiber's `AbortSignal` to each SDK call, so interrupting the
  open or a call aborts it and closing the scope closes the client.

## Verify the change

Run typechecks and the relevant tests in the affected workspace. When a test is
needed, exercise the actual operation and substitute external dependencies with
test layers where useful. Use real temporary resources when testing platform
behavior. For resource changes, verify failure and interruption paths as well
as success, including that cleanup finishes before shutdown returns.

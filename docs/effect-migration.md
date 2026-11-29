# Effect migration

[Development](development.md) · [Package boundaries](package-boundaries.md) · [Transport](transport.md)

Wisp's TypeScript workspaces are moving to idiomatic Effect v4 (`effect` 4.1.3).
The goal is a codebase where every side effect, dependency, failure, resource
and piece of background work goes through Effect, and data is modeled with
`Schema`. Wrapping existing Promise and class code in Effect is not the goal:
it keeps both styles and the problems of each.

Pure logic stays plain TypeScript (`reasoning.ts`, `context-windows.ts`, the
simulation adapters). Effect code calls it directly.

## Rules

1. **Replace, don't wrap.** A migrated module has no `async`, `new Promise`,
   `try`/`catch`, thrown expected failures or `Effect.run*` inside it.
   `Effect.tryPromise` appears only in adapters around third-party Promise APIs
   (AI SDK, MCP SDK, PostHog, impit) and maps the failure to a
   `Schema.TaggedError`. `Effect.promise` is never used for work that can fail:
   it turns a rejection into a defect. A migrated module imports nothing from
   `zod` itself: until [phase 1](#1-schema) converts them, it takes contract
   types and schemas from the contract module (`@wisp/agent/contract/...`,
   `@wisp/protocol/...`). A migrated file starts with `// @effect-migrated`,
   and `tests/effect-migrated.test.ts` fails while it still has a scoreboard
   pattern. A migrated file has no `as` casts (`as const` aside), `any`, non-null
   assertions, `@ts-ignore` comments or `JSON.parse`: fix the type, or decode
   with `Schema` (the same test runs oxlint's type-aware rules on it).
2. **Leaves before the root.** Migrate platform adapters, then domain services,
   then HTTP, then `apps/server/src/runtime.ts`. Until the root is migrated,
   `makeServer` declares the migrated services in its requirements and
   `main.ts` provides them with one layer; no `Layer.build` and `Context.get`
   inside the root. Unmigrated consumers keep their current interface, and
   `runtime.ts` adapts a migrated service for them in one marked block until
   they migrate.
3. **Services by default.** Anything with dependencies, state or a lifecycle is
   a `Context.Service` with a layer (`Layer.effect` returning `Service.of(...)`)
   and `Effect.fn('Service.operation')` methods. Factories that take a bag of
   callbacks (`createX({ changed, saveChats, ... })`) are not used.
4. **Observable state, not callbacks.** Shared state lives in a service backed
   by `SubscriptionRef`. Whatever reacts to it (the addon snapshot publisher,
   chat persistence) subscribes to its changes; nothing calls `changed()`.
5. **Typed failures.** Expected failures are `Schema.TaggedError`s in the error
   channel. `Error` and `unknown` error types appear only at a boundary that
   maps them right away.
6. **Closed layers.** Consumers depend on the domain service, not on the
   infrastructure under it: don't `Layer.provideMerge` `SqlDatabase` out to
   them, and don't use `Layer.mergeAll` or `provideMerge` just to make types
   check.
7. **Tests through Effect.** `it.effect` and `layer(...)` from `@effect/vitest`,
   test layers instead of partial objects cast with `as unknown as`, and
   `TestClock` instead of real sleeps or fake timers.
8. **One module per PR.** A PR converts one module end to end (implementation,
   consumers and tests) and deletes the old path, including package exports and
   names nobody imports anymore; no compatibility aliases. The module's own zod
   schemas move to `Schema` in the same PR; only shared contract schemas
   (`@wisp/protocol`, `@wisp/agent/contract`) wait for phase 1. A migration PR
   changes no behavior; a behavior change gets its own PR (see phase 9). Wire
   formats, files on disk and the contracts with the Rust host and the addon stay
   byte-compatible.

## From → to

| Today                                    | Effect                                                                                                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `zod`                                    | `Schema`, `Schema.TaggedError`, brands; `effect/StandardSchema` where the AI SDK takes a schema          |
| Hono, `@hono/node-server`, `hono/client` | `HttpApi` (contract in `@wisp/protocol`), `HttpApiBuilder`, `NodeHttpServer`; `HttpApiClient` in Desktop |
| `fetch`                                  | `HttpClient` with `retryTransient` and Schema-decoded bodies                                             |
| `node:fs`, `json-file.ts`                | `FileSystem`, `Path`, `Schema.fromJsonString`                                                            |
| `node:child_process`                     | `ChildProcess` (`effect/process`)                                                                        |
| `process.env`                            | `Config`; tests use `ConfigProvider`                                                                     |
| `setTimeout`, `setInterval`              | `Schedule`, `Effect.sleep`, `Effect.timeout`, fibers forked in the owning layer's scope                  |
| Mutable `state` and `changed()`          | `SubscriptionRef`, `PubSub`, `Stream`                                                                    |
| `shutdownRequested`, `engineReady`       | The scope's finalizers, `Latch`                                                                          |
| Hand-rolled fibers, locks and caches     | `FiberHandle`, `FiberMap`, `Semaphore`, `Cache`, `Effect.cachedWithTTL`                                  |
| `jose`, `randomBytes`                    | `effect/jose`, `effect/crypto`                                                                           |
| API keys and tokens as `string`          | `Redacted`                                                                                               |
| `Date.now()`                             | `Clock`, `DateTime`                                                                                      |
| `process.argv` in scripts                | `effect/cli`                                                                                             |
| Plain Vitest                             | `@effect/vitest`, `TestClock`                                                                            |

## Kept as they are

- **AI SDK** (`ai` and its providers), behind Effect services. Effect AI v4
  ships providers for OpenAI, Anthropic, OpenRouter, Amazon Bedrock and
  OpenAI-compatible APIs; Wisp uses 19 AI SDK provider packages plus
  OpenRouter, and Google has no v4 package.
- **`@modelcontextprotocol/sdk`**, behind a thin Effect adapter in
  `apps/agent/src/integrations/mcp/connection.ts`; see the phase 6 spike for
  why `effect/ai`'s `McpClient` does not replace it yet, and when to look again.
- **Drizzle** as the query builder on `@effect/sql-sqlite-node`
  (`drizzle-orm/effect-sqlite-node`), with drizzle-kit migrations.
- **Libraries without an Effect equivalent** (PostHog, OpenFeature, impit,
  linkedom, turndown, marked, fengari), behind services.
- **Out of scope:** `apps/web` (Next.js), the Rust host and the Lua addon. The
  Desktop React UI is an optional last phase.

## Target structure

The migration also fixes where code lives, so the rewritten modules land in a
layout worth keeping. Today `apps/server/src/` mixes the entry point, platform
helpers, domain services and code on its way out at its root; `chat/` and
`reply/` import each other; HTTP servers sit in `api/`, `agent/`, `models/`
and `auth/`; and `integrations/` holds settings that every domain reads.

### Principles

1. **Folders by domain, not by kind.** A folder is about one part of Wisp (chats,
   routines, the game connection) and owns its services, repository, schemas,
   desktop API handlers and the agent host port it implements. No `services/`,
   `utils/` or `helpers/` folders. A domain is a part of Wisp, not a feature:
   new features land in an existing domain, and a domain that grows gets
   subfolders inside it.
2. **`platform/` for the machine and the network.** Configuration, logging, the
   HTTP client, JSON settings files and the secret vault: adapters every domain
   may use, with no domain logic.
3. **`http/` for servers.** Listeners, security middleware and which API is
   served where. Handlers stay in their domain (`api.ts`) and stay thin.
4. **`index.ts` is a domain's public surface.** Other domains import it as
   `#/<domain>` (`#/routines`, `#/integrations/search`) and platform modules as
   `#/platform/<name>`, through the `imports` field of `apps/server/package.json`:

   ```json
   "imports": { "#/platform/*": "./src/platform/*.ts", "#/*": "./src/*/index.ts" }
   ```

   Node 26, TypeScript, Vitest and esbuild resolve it as is; `#/` is Node's native
   form of the `~/` and `@/` aliases other tools configure in `tsconfig` paths,
   which plain Node would ignore at runtime. `index.ts` exports
   explicitly (the service, its layer, and the schemas, types and errors other
   domains need), never `export *`. Everything else in the folder is private:
   only files inside the domain import it, with relative paths. A small domain
   can be just its `index.ts`. `tests/domain-boundaries.test.ts` enforces this
   in `apps/server/src` for each domain with a door (an `index.ts`, or
   `platform/`): files marked `// @effect-migrated` reach it through `#/`, no
   file outside it imports its private files (`runtime.ts` and `main.ts` aside
   until phase 5), such domains don't import each other in a cycle, and no file
   joins today's `src/` root.

5. **One direction.** `platform/` ← domains ← `http/` ← `server.ts`, and
   folders never import each other in a cycle.
6. **The root holds the entry point and the layer graph only:** `main.ts` and
   `server.ts`. Nothing else is added there.
7. **Contracts stay in packages:** `@wisp/protocol` (Desktop and server,
   including the `HttpApi`), `@wisp/agent/contract` (agent and host),
   `@wisp/wow-bridge` (addon wire format), `@wisp/db` (SQLite schema).
8. **Names.** kebab-case and one main export per file. Inside a domain, name a
   file by its role or concept without repeating the domain (`routines/repo.ts`,
   `routines/scheduler.ts`, not `routines/routine-store.ts`); qualify only when
   two files in one folder share a role (`users-repo.ts`, `accounts-repo.ts`).
9. **Tests mirror the domains** under `apps/server/tests/`
   (`tests/routines/scheduler.test.ts`). A test may import its own domain's
   private files and other domains through `#/<domain>`.

### `apps/server/src`

```text
main.ts           process entry: Layer.launch(ServerLayer) with NodeRuntime.runMain
server.ts         ServerLayer, the layer graph (today's runtime.ts)
platform/         config, http-client, json-file, logger, errors, secret-vault
http/             desktop (Desktop HttpApi server), agent (model proxy, MCP relay)
routines/         index (Routines service), repo, scheduler, gate, api
chat/             index, repo, lifecycle, projection, history, titles, references, replies, api
session/          index: SessionState on SubscriptionRef and its change stream
game/             transport, packet receiver, snapshot publisher, item loading, the agent's Game port
turns/            agent engine wiring, turn runner, turn context, agent history and sessions
auth/             ChatGPT sign-in and its callback page, account operations
models/           connections, catalog, failures, timing, proxy handler, response stream
capabilities/     capability switches and integration availability
integrations/     one domain per external service: everloot/, mcp/, search/, simulation/, thewowdb/
memory/  panels/  features/  telemetry/  settings/  migrations/  evals/
```

| Today                                                                                               | Target                                            |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `runtime.ts`                                                                                        | `server.ts` (phase 5)                             |
| `runtime-resources.ts`, `application-database.ts`, `loopback-server.ts`                             | Deleted by phases 3–5                             |
| `app-config.ts`, `http-client.ts`, `json-file.ts`, `logger.ts`, `errors.ts`, `auth/secret-vault.ts` | `platform/` (`app-config.ts` becomes `config.ts`) |
| `api/desktop-server.ts`; the listener in `agent/agent-server.ts`                                    | `http/`                                           |
| `api/desktop-handler.ts`                                                                            | Each domain's `api.ts` (phase 4)                  |
| `session-state.ts`                                                                                  | `session/`                                        |
| `features.ts`, `telemetry.ts`, `bridge-config.ts`                                                   | `features/`, `telemetry/`, `settings/`            |
| `account-operations.ts`                                                                             | `auth/`                                           |
| `reply/*`                                                                                           | `chat/` (ends the `chat` ↔ `reply` cycle)         |
| `agent/turn-runner.ts`, `agent-history.ts`, `agent-session.ts`, `chat/context.ts`                   | `turns/`                                          |
| `integrations/capabilities.ts`, `integrations/integration-state.ts`                                 | `capabilities/`                                   |
| `integrations/gear-search.ts`, `integrations/item-sources.ts`                                       | `integrations/everloot/`                          |
| `integrations/thewowdb.ts`                                                                          | `integrations/thewowdb/`                          |
| `routines/routine-store.ts`, `chat/chat-record.ts` and other prefixed files                         | Role names in their domain (`repo.ts`, …)         |

Already moved: `session/` [#378](https://github.com/fedeya/wisp-ai/pull/378), `features/` [#354](https://github.com/fedeya/wisp-ai/pull/354), `telemetry/` [#353](https://github.com/fedeya/wisp-ai/pull/353),
`capabilities/` [#360](https://github.com/fedeya/wisp-ai/pull/360), `turns/` ([#383](https://github.com/fedeya/wisp-ai/pull/383), [#384](https://github.com/fedeya/wisp-ai/pull/384)), `integrations/search/`
[#343](https://github.com/fedeya/wisp-ai/pull/343) and `integrations/mcp/` [#362](https://github.com/fedeya/wisp-ai/pull/362), `reply/*` into `chat/replies/` ([#394](https://github.com/fedeya/wisp-ai/pull/394),
[#396](https://github.com/fedeya/wisp-ai/pull/396), [#400](https://github.com/fedeya/wisp-ai/pull/400)), `migrations/` and `evals/` ([#379](https://github.com/fedeya/wisp-ai/pull/379), [#380](https://github.com/fedeya/wisp-ai/pull/380)); `application-database.ts`
is deleted [#384](https://github.com/fedeya/wisp-ai/pull/384). `agent/agent-session.ts` and `chat/context.ts` have not
reached `turns/` yet.

### `apps/agent/src`

The agent is a library: the server runs it in process, and the evals are a
second host that provides its own ports (`apps/agent/evals/runtime/harness.ts`).
Principles 1, 5, 7 and 8 apply to it. It has no entry point, platform adapters
or servers, so its root holds only `engine.ts`, its doors are the package's
exports rather than `#/` imports, and its tests keep their layout.

Until phase 6's moves it broke principle 5: six of its eight folders
(`execution`, `host`, `integrations`, `models`, `tools` and `wisp`) imported
each other in one cycle. Three spots caused it:

- `execution/engine-errors.ts` held the errors that `host/`, `integrations/`,
  `models/`, `tools/` and `wisp/` import, so each of them depended on
  `execution/`, and `execution/` depends on most of them.
- `tools/` held both the API for writing a tool and the assembly of each
  turn's tools (`turn-tools.ts`, `turn-toolbox.ts`), which reads the catalog in
  `wisp/` while the catalog imports `tools/`.
- `host/` mixed the ports with the agent's own configuration, and two of its
  files imported `tools/` (`engine-config.ts`) and `wisp/` (`agent-config.ts`).

The contract was split as well: the ports were in `host/` and the data they
carry in `contract/`. `Game` and `Memory` still fail with a plain `Error`
rather than `HostError`. The package has 24 single-file exports besides
`./contract/*`: `./memory`, `./agent-memory` and `./memory-history` are a port,
the memory slots the tools use and an in-memory history store, and nothing
imports `./tools`.

```text
engine.ts      AgentEngine and its layer
contract/      what the agent needs from its host: each port, the data it carries, HostError
config/        the agent's own settings: AgentConfig, environment variables, capability switches
session/       the session log, with its HistoryStore port
models/        providers, reasoning, context windows, tool support, session models, ModelError
integrations/  mcp/ (connections, manager, MCP tools, Everloot) and web/ (fetch, tunnel, impit)
tools/         the API for writing a tool: defineTool, enabledTool, runGame
wisp/          the catalog: instructions, skills, authored tools and registry, memory, dungeon loot
execution/     the turn: loop, events, input, compaction, usage, toolbox, tool_search and tool_call
```

Each folder imports only the folders to its left here, and folders on one
level don't import each other:

```text
contract < config < session, models, integrations < tools < wisp < execution < engine.ts
```

`tests/agent-layers.test.ts` enforces this order, with no baseline. It counts
every import: relative paths, `import type`, and the package's own
`@wisp/agent/...` specifiers, which the catalog uses, resolved through the
package's `exports`.

The turn sits above the catalog: `execution/` assembles each turn's tools from
`wisp/`, which writes them with `tools/`.

- **A port lives with the data it carries.** A port is a `Context.Service` the
  host provides. `contract/` holds each one with the schemas of what it takes
  and returns, the rules for reading them (`inspectionParseOptions`,
  `selectionValues`), and `HostError`, which every port fails with.
  `HistoryStore` stays in `session/`, next to the format it stores.
- **`contract/` is a leaf.** It imports only `effect`, `@wisp/protocol` and its
  own files. `tool-inputs.ts` stays in it, because most contract schemas are
  built from it.
- **Only the contract lives in `contract/`.** What only the server uses moves to
  the server, as `contract/model-errors.ts` does after phase 4.
  `recordContextUsage` stays: the server and the evals both read the agent's
  usage events with it.
- **One door per area.** The package exports `./engine`, `./contract/*`,
  `./config`, `./models` (built to `dist/`, as today, for the installed
  bridge), `./mcp`, `./tool` and `./content`. The catalog reaches the tool API
  only through `@wisp/agent/tool`, and integration tests use the same doors.

| Today                                                                                          | Target                                                                     |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `tools/turn-tools.ts`, `tools/turn-toolbox.ts`                                                 | `execution/`; `SKILL` stays in `tools/`                                    |
| `ToolStub` and `ToolStubOutcome` in `tools/turn-tools.ts`                                      | `contract/engine-config.ts`, with the port that takes them                 |
| `AgentConfig`'s default `contentRoot`, imported from `wisp/content.ts`                         | Applied by `wisp/content.ts` itself                                        |
| `host/game-access.ts`, `host/engine-config.ts`, `host/mcp-storage.ts`                          | `contract/game.ts`, `contract/engine-config.ts`, `contract/mcp-storage.ts` |
| `host/memory.ts`                                                                               | `contract/memory.ts`, beside the memory schemas                            |
| `host/agent-config.ts`, `host/capabilities.ts`, `host/environment.ts`, `host/read-settings.ts` | `config/`                                                                  |
| `HostError`, `hostCall` and `errorText` in `execution/engine-errors.ts`                        | `contract/errors.ts`                                                       |
| `ModelError`, `modelCall` and `modelError` in it                                               | `models/errors.ts`                                                         |
| `TurnError`, `turnCause` and `CompactionFailed` in it                                          | `execution/errors.ts`                                                      |
| `integrations/mcp-*.ts`, `integrations/everloot.ts`                                            | `integrations/mcp/`                                                        |
| `contract/agent-rpc.ts`                                                                        | Keeps `ModelHost`, `selectedModel` and `MODEL_SESSION_HEADER`              |
| `contract/model-errors.ts`                                                                     | The server, beside `errorMessage`, after phase 4                           |
| 24 single-file exports besides `./contract/*`                                                  | The doors above                                                            |

`errorText` goes with `HostError` rather than to `tools/`, because
`integrations/web/` uses it and `tools/` imports `integrations/`. Already
moved: the turn's tool assembly to `execution/`, and `host/` to `contract/` and
`config/` ([#436](https://github.com/fedeya/wisp-ai/pull/436), [#437](https://github.com/fedeya/wisp-ai/pull/437)), and the errors to the folders
that own them [#438](https://github.com/fedeya/wisp-ai/pull/438), and the MCP files to `integrations/mcp/`
[#441](https://github.com/fedeya/wisp-ai/pull/441); [phase 6](#6-agent) lists the PRs.

### Moving files

- A migration PR moves the module it rewrites to its target folder, with its
  tests, and updates every import. New modules go straight to their target.
- A module that only needs to move gets a move-only PR, so Git shows renames
  and nothing else; it is never mixed with a rewrite of another module.
- Moving keeps a file's package export name; replacing a module's API renames
  or removes the export (rule 8).
- A file that moves into its domain drops the domain prefix from its name
  (`routines/routine-record.ts` → `routines/repo.ts`), and its importers from
  other domains switch to `#/<domain>`.

## Phases

Each item is one PR unless it says otherwise. It is ticked after that PR
merges.

### 0. Standard and guardrails

- [x] This plan and the Effect rules in `AGENTS.md` ([#312](https://github.com/fedeya/wisp-ai/pull/312), [#317](https://github.com/fedeya/wisp-ai/pull/317), [#320](https://github.com/fedeya/wisp-ai/pull/320)).
- [x] `@effect/vitest` in the workspaces with Effect tests, with
      `packages/db`'s tests as the example ([#313](https://github.com/fedeya/wisp-ai/pull/313)).
- [x] Ratchets: Effect language service diagnostics as errors where the code is
      already clean, restricted imports for clean folders, and a scoreboard
      test that fails when a count of non-Effect patterns goes up ([#314](https://github.com/fedeya/wisp-ai/pull/314)).
- [x] The `// @effect-migrated` marker: a marked file fails on any scoreboard
      pattern, `JSON.parse`, or a type-aware lint finding for unchecked casts,
      `any`, non-null assertions, `ts-ignore` and plain `as` casts ([#321](https://github.com/fedeya/wisp-ai/pull/321),
      [#330](https://github.com/fedeya/wisp-ai/pull/330), [#331](https://github.com/fedeya/wisp-ai/pull/331)).
- [x] Domain boundaries: the `imports` field in `apps/server/package.json` and a
      test that fails on a relative import that leaves its domain folder, a cycle
      between folders, or a new file at the `src/` root. It covers the migrated
      domains and grows with them ([#325](https://github.com/fedeya/wisp-ai/pull/325)).
- [ ] Stricter compiler, one workspace at a time: `noUncheckedIndexedAccess` is
      on in `protocol`, `db` and `releases` ([#327](https://github.com/fedeya/wisp-ai/pull/327)), `apps/agent` ([#328](https://github.com/fedeya/wisp-ai/pull/328)), `scripts` ([#332](https://github.com/fedeya/wisp-ai/pull/332)),
      `wow-bridge` ([#337](https://github.com/fedeya/wisp-ai/pull/337)), `game-data` ([#338](https://github.com/fedeya/wisp-ai/pull/338)), `tests` ([#342](https://github.com/fedeya/wisp-ai/pull/342)) and `apps/desktop` ([#344](https://github.com/fedeya/wisp-ai/pull/344));
      left is `apps/server` (241 errors, 217 of them in its tests).
- [x] `noImplicitOverride`, `noImplicitReturns` and `noFallthroughCasesInSwitch`
      are on in `tsconfig.base.json` ([#339](https://github.com/fedeya/wisp-ai/pull/339), [#337](https://github.com/fedeya/wisp-ai/pull/337), [#338](https://github.com/fedeya/wisp-ai/pull/338), [#344](https://github.com/fedeya/wisp-ai/pull/344),
      [#348](https://github.com/fedeya/wisp-ai/pull/348)), and no workspace that extends it repeats them.
      `apps/desktop/src/tsconfig.json` and `apps/web/tsconfig.json` do not extend
      the base, so they keep their own.
- [ ] The type-aware lint rules (`no-unsafe-*`, `no-unsafe-type-assertion`,
      `consistent-type-assertions`, `no-non-null-assertion`, `no-explicit-any`) go
      from `warn` to `error` repo-wide once their counts reach zero. Every rule
      at `warn` is ratcheted: `tests/lint-baseline.test.ts` fails when its count
      in a workspace rises above `tests/lint-baseline.json`, which is lowered
      with `pnpm --filter @wisp/tests lint:baseline` after merging, and the rule
      goes to `error` at zero.
- [ ] Mark the files that are already clean with `// @effect-migrated`, so they
      cannot regress (`pnpm --filter @wisp/tests effect:audit` reports them as
      clean): in `apps/agent`, `execution/turn-input.ts`,
      `models/{context-windows,prompt-cache,tool-support}.ts`,
      `wisp/tool-registry.ts` and the tools `wow__get_settings`,
      `wow__query_character` and `wow__query_training`; in `apps/server`,
      `chat/{chat-projection,conversation-title,sessions}.ts`, `errors.ts`,
      `game/addon-version.ts` and `integrations/simulation/adapters/`; and
      `packages/db/src/schema.ts` and `packages/protocol/src/addon-helpers.ts`.
      One small PR.

### 1. Schema

- [x] `@wisp/protocol`, in one PR: every file feeds the Desktop API contract
      through `desktop.ts` and `desktop-routes.ts`. Desktop gains `effect` ([#336](https://github.com/fedeya/wisp-ai/pull/336)).
- [x] `apps/agent/src/contract`, one PR per tool family (inspection, actions,
      presentation and UI, panels, routines and simulation). The model must see
      the same schemas: `apps/agent/tests/tool-schemas.test.ts` snapshots every
      tool's JSON Schema, and a family's PR leaves that snapshot unchanged.
      Inspection ([#346](https://github.com/fedeya/wisp-ai/pull/346)), with the shared building blocks in
      `contract/tool-inputs.ts`; actions, with the settings update and undo
      [#352](https://github.com/fedeya/wisp-ai/pull/352); simulation [#356](https://github.com/fedeya/wisp-ai/pull/356) (routines needed nothing: `wisp__manage_routine`
      and its RPC request were already on `@wisp/protocol`); presentation, UI and
      panels in one PR [#363](https://github.com/fedeya/wisp-ai/pull/363), because panels embed the UI schema; and the
      database contract, the rest of the RPC messages, the turn's stream and usage
      readers and the fixed tools [#373](https://github.com/fedeya/wisp-ai/pull/373). Accepted differences: an explicit
      `undefined` for an optional or defaulted key is rejected, error text comes
      from Schema except the refinement messages (kept word for word), and the
      server decodes `polestar_guide`'s `{ kind, args }` envelope closed, where
      zod dropped an unknown envelope key.
- [ ] The remaining `zod` in `apps/server` and `apps/agent`; drop the
      dependency. Left in `apps/agent`: the zod branch of `ToolDefinition`
      (`tools/tool.ts`) and its handling in `tool_call` and `tool_search`
      (`execution/turn-tools.ts`), which no authored tool uses anymore. Left in
      `apps/server`: `session/chat.ts`, `chat/context.ts`, `chat/events.ts`,
      `game/packet-receiver.ts` and `agent/agent-server.ts`.

### 2. Platform adapters

- [x] App configuration on `Config` (`WISP_*` variables, app paths).
- [x] `json-file.ts` and the bridge config on `FileSystem` and `Schema`, with
      the same file formats: `platform/json-file.ts` and the `Settings` service
      for `config.local.json` ([#341](https://github.com/fedeya/wisp-ai/pull/341)). Capabilities [#360](https://github.com/fedeya/wisp-ai/pull/360), the MCP manager [#362](https://github.com/fedeya/wisp-ai/pull/362) and
      model connections [#371](https://github.com/fedeya/wisp-ai/pull/371) moved to it. The root `json-file.ts` stays only
      for the desktop server and goes with it in phase 4.
- [x] `SecretVault` on `ChildProcess`, secrets as `Redacted`.
- [x] `Simulator` on `ChildProcess` and `Stream`.
- [x] One `HttpClient` layer; TheWoWDB, web search (Exa and public) and model
      discovery on it: TheWoWDB ([#316](https://github.com/fedeya/wisp-ai/pull/316)), web search [#343](https://github.com/fedeya/wisp-ai/pull/343) and model discovery
      [#371](https://github.com/fedeya/wisp-ai/pull/371). The Wowhead search had no caller and was removed [#349](https://github.com/fedeya/wisp-ai/pull/349).
- [x] `ChatGPTAuth`: `HttpClient`, `effect/jose`, `Redacted`, refresh on a
      `Schedule`, callback server on `HttpRouter` ([#329](https://github.com/fedeya/wisp-ai/pull/329)).

### 3. Domain services and state

- [x] SQL repositories (routines, panels, memory, chats, agent history) on
      `SqlDatabase`. They move together: a synchronous connection and an Effect
      connection to the same file in one process can lock each other. One
      commit per store, and no behavior changes (`BEGIN IMMEDIATE`, row
      validation) in this PR [#384](https://github.com/fedeya/wisp-ai/pull/384). Write transactions were already
      `BEGIN IMMEDIATE`, and the startup read of chats stays deferred (phase 9).
      `ApplicationDatabase` and the synchronous migrator are gone, `@wisp/db`'s
      file helpers run on `FileSystem`, and store failures are typed, so they
      read "Could not write saved routines" where the raw SQLite message showed.
- [x] `ModelConnections` and the model catalog refresh [#371](https://github.com/fedeya/wisp-ai/pull/371): connections and
      keys in a `Ref`, the catalog a `SubscriptionRef`, every provider answer and
      `connections.json` decoded with `Schema`, keys `Redacted` until the header
      that sends them.
- [x] `WebSearch` settings: web search is the `integrations/search` domain, an
      Effect service on `HttpClient`, `ChatGPTAuth`, `SecretVault` and
      `FileSystem` [#343](https://github.com/fedeya/wisp-ai/pull/343). Cancelling a search interrupts it.
- [x] `CapabilitySettings` and `IntegrationState`, with the health check on a
      `Schedule` [#360](https://github.com/fedeya/wisp-ai/pull/360). `capabilities.json` is read when `ServerLayer` builds,
      `changed()` follows the write of the agent's file, and a
      `capabilities.json` that is not JSON fails with "Invalid capability
      settings; the file was preserved".
- [x] `Features`: OpenFeature behind a service, flag values in a
      `SubscriptionRef` [#354](https://github.com/fedeya/wisp-ai/pull/354).
- [x] `UsageTelemetry`: PostHog behind a service, flushed in a finalizer
      [#353](https://github.com/fedeya/wisp-ai/pull/353). It closes with `ServerLayer`, after `makeServer`'s scope (turns
      still drain first); `before_send` no longer re-reads `telemetry.json`
      synchronously, and the installation id check (`Schema.isUUID`) accepts the
      uppercase max UUID.
- [x] `SessionState` on `SubscriptionRef`; the snapshot publisher and chat
      persistence subscribe to it, and `changed()` goes away [#378](https://github.com/fedeya/wisp-ai/pull/378). Chats are
      still edited in place; see the immutable `Chat` item below.
- [x] Turn runner and routine scheduler: fibers in `FiberMap` and
      `FiberHandle`, ticks on `Schedule`; `shutdownRequested` and
      `engineReady` become the scope and a `Latch` [#383](https://github.com/fedeya/wisp-ai/pull/383). Ticks run on
      `Schedule.windowed`, the windows `setInterval` fired in; the
      `Schedule.fixed` change stays in phase 9.
- [x] `reply/*` into `chat/replies/`, which ends the `chat` ↔ `reply` cycle: the
      reply content with typed hidden and shown previews [#394](https://github.com/fedeya/wisp-ai/pull/394), the legacy
      NDJSON reader on `Schema` [#396](https://github.com/fedeya/wisp-ai/pull/396), and the reply projection, whose
      `acceptPresentation` is an Effect that fails with `PresentationRejected`
      [#400](https://github.com/fedeya/wisp-ai/pull/400). `reply/` is gone.
- [x] The desktop import and the addon rename (`migrations/`) [#379](https://github.com/fedeya/wisp-ai/pull/379) and the
      eval bridge (`evals/`) [#380](https://github.com/fedeya/wisp-ai/pull/380) on `FileSystem`, `HttpClient`, `Config`,
      `ChildProcess` and `effect/cli`, with typed failures and the same files
      written. The eval bridge sets no environment variable anymore:
      `SecretVault.HelperOptions` gains `env` for the vault helper.
- [ ] Immutable `Chat`: the reply projection returns the next chat and
      `SessionState.updateChat(id, f)` stores it, so `SessionState.commit` and
      the packet receiver's `stage` become one `update` per packet. Today the
      reply projection, the `chat-lifecycle` helpers, the turn runner and the
      packet receiver edit a chat in place and call `commit` ([#378](https://github.com/fedeya/wisp-ai/pull/378), [#383](https://github.com/fedeya/wisp-ai/pull/383)).
- [ ] `chat/` on Effect: `chat/events.ts` first (zod, casts), then `context.ts`,
      `chat.ts`, `chat-model.ts`, `chat-lifecycle.ts`, `history.ts` and
      `references.ts`, with a `chat/index.ts` door. After `events.ts`, the reply
      projection becomes a scoped service the runner builds in each turn's scope,
      its presentation waiters complete through Effect instead of
      `Deferred.doneUnsafe`, and its `flush` takes `Clock` time, so the runner
      test that mocks `Date.now` moves to `TestClock` ([#400](https://github.com/fedeya/wisp-ai/pull/400)). The preview
      `WeakMap` in `chat/replies/content.ts` stays module state [#394](https://github.com/fedeya/wisp-ai/pull/394).
- [ ] `game/`: `packet-receiver.ts` (zod, Node I/O, thrown failures),
      `transport-connection.ts`, `addon-snapshot.ts`, `item-loading.ts` and
      `agent-game-access.ts`, the agent's `Game` port; with `integrations/gear-search.ts`
      and `integrations/item-sources.ts` moving to `integrations/everloot/`.
- [ ] `models/`: a `models/index.ts` door, with its consumers on `#/models`;
      `model-failures.ts` (Node I/O) and `model-timing.ts`; and
      `response-stream.ts`, whose `readCompletedResponse` has one caller left,
      the model proxy: move its run there, which drops the file's
      `allow=effectRuns`, and share one `completedResponse` with
      `integrations/search/responses.ts`, which has its own copy. The model proxy
      itself goes with phase 4.
- [ ] The small server files that are not migrated yet: `account-operations.ts`
      (to `auth/`), `agent/agent-session.ts` and `chat/context.ts` (to `turns/`),
      `routines/routine-gate.ts`, `migrations/replies.ts`,
      `migrations/product-json.ts` (see phase 9) and `main.ts`'s timer. The
      record helpers (`routines/routine-record.ts`, `panels/panel-record.ts`) go
      with row validation in phase 9. `auth/callback-server.ts` keeps its Node
      HTTP server, an allowed edge.

### 4. HTTP

- [ ] Desktop API as an `HttpApi` in `@wisp/protocol`, replacing
      `desktop-routes.ts`: `HttpApiBuilder` handlers, bearer and no-`Origin`
      middleware, body limit, `NodeHttpServer`. Compatible with what the Rust
      host uses (`desktop.json`, the bearer token, `/addon/transport`). The root
      `json-file.ts` goes with it.
- [ ] Desktop client: `HttpApiClient` over an `HttpClient` that sends requests
      through Tauri's `server_request`; removes `hono` from Desktop.
      `desktop-routes.ts` types Desktop's Hono client, so this item and the
      previous one land together, or the client keeps the Hono types until it
      moves.
- [ ] Agent server: the remaining RPC routes become direct calls to host
      services (which also removes the bridge URL and token fallbacks in
      `host/agent-rpc.ts`); the model proxy and MCP relay move to `HttpRouter`
      with streamed responses. `models/model-proxy.ts` moves here, and so does
      the eval bridge's `/model/responses` route, which hands requests to the
      proxy (`evals/bridge.ts`). Each of the seven routes (`title`, `present`,
      `panels`, `routines`, `simulate`, `database` and `wowhead`) that stays the
      host's job becomes a port in `apps/agent/src/contract/`, beside its
      schemas, as the agent's [target structure](#appsagentsrc) says; a route
      whose work belongs in the agent
      ([package boundaries](package-boundaries.md#keep-tool-implementation-with-the-agent))
      moves there instead, and its schema leaves `contract/` with its tool.
      `contract/agent-rpc.ts` keeps `selectedModel` and `MODEL_SESSION_HEADER`,
      and `contract/model-errors.ts` moves to the server once the agent's
      `models/connection-model.ts`, the only agent file that uses it, is gone.

### 5. Composition root

- [ ] `runtime.ts` becomes one `AppLayer`, and `main.ts` runs
      `Layer.launch(AppLayer)` with `NodeRuntime.runMain`. Shutdown order
      follows the layer graph. `startup()`, `RuntimeResources`,
      `releaseRuntimeResource`, `Effect.uninterruptible` and `runPromiseWith`
      are deleted.

### 6. Agent

- [x] `process.env` on `Config` (`WISP_AGENT_CONTENT`, `WOW_CAPABILITIES_FILE`,
      `WISP_ENGINE_EXECUTABLE`, and the MCP passthrough variables and
      `tokenEnv`) [#345](https://github.com/fedeya/wisp-ai/pull/345). An `AgentConfig` service reads the static settings
      once; `host/environment.ts` matches Windows names without regard to case.
      The default `ConfigProvider` copies `process.env` once, at the first
      `Config` read. `host/agent-rpc.ts` keeps its two reads (the bridge URL and
      token fallbacks), which go with phase 4's direct calls.
- [x] Web fetch (impit, linkedom, turndown) and the public web tunnel as scoped
      services [#355](https://github.com/fedeya/wisp-ai/pull/355): the page store, the CONNECT tunnel and impit are
      services, and each fetch's tunnel lives in a scope that its timeout or the
      turn's cancellation closes, so a cancelled turn interrupts the fetch.
- [x] Spike: `effect/ai`'s `McpClient` against `@modelcontextprotocol/sdk`;
      record the decision here. **Decision (2026-11-28): keep the SDK behind a
      thin Effect adapter.** Effect 4.1.3's client (`effect/ai`, experimental)
      handles Streamable HTTP with a bearer header, session ids, paginated
      tool lists, structured results, per-call timeouts and cancellation, and
      it passes a tool's JSON Schema through unchanged. Prototypes on Windows
      also showed five blockers:
  - It speaks only protocol 2025-11-25 and 2026-07-28, with no fallback, so it
    refuses servers on 2025-06-18 or older; the SDK accepts five versions.
  - It has no legacy SSE transport, which Wisp offers as a server setting.
  - It spawns stdio servers without cross-spawn, so `npx.cmd` and other
    `.cmd`/`.bat` commands fail with `spawn EINVAL`.
  - A non-JSON line on a stdio server's stdout closes the connection; the SDK
    skips it.
  - Its API is still marked experimental.

  The adapter wraps only the SDK calls (connect, list, call, close) in
  `Effect.tryPromise` with the fiber's signal, decodes tools and results into
  Wisp-owned schemas, and fails with a tagged `McpConnectionError`; the manager
  owns the connection cache. Look again when Effect's client negotiates down to
  2025-06-18 and either ships SSE or Wisp drops it (a phase 9 decision).

- [x] The MCP adapter and manager, as the spike decided. `mcp-connection.ts` is
      the one thin Effect adapter around the SDK, with Wisp-owned schemas for
      tools and results and a tagged `McpConnectionError` [#358](https://github.com/fedeya/wisp-ai/pull/358). `McpManager`
      is a service whose layer owns a `ScopedCache` of connections, with its
      storage a host port (`McpStorage`) that the server implements [#362](https://github.com/fedeya/wisp-ai/pull/362). An
      open nobody waits for anymore is cancelled, the connections close with
      `ServerLayer` (after `makeServer`'s finalizers), and the SSE event stream
      request no longer carries `redirect` (no profile uses SSE with it).
- [x] The agent's turn loop, session history and the small contract and tool
      helpers around them on Effect and Schema [#377](https://github.com/fedeya/wisp-ai/pull/377). The session log is two
      services: `HistoryStore`, the persistence port the server implements, and
      `SessionHistory`, which decodes the rows for the engine.
      `normalizeModelError` is an Effect; its one unmigrated caller, the AI SDK
      `fetch` callback in `connection-model.ts`, runs it until phase 4 removes
      that file.
- [ ] Agent tools: `ToolDefinition.execute` returns an Effect, and a bound
      `ToolContext` makes `gameAccess` and `runEffect` required, so `runGame` in
      `tools/game-tool.ts` has no missing-context branch and its `throw` goes.
      That removes the 20-odd `async execute` and the casts in `wisp/tools/**`,
      and with them the zod branch of `ToolDefinition`; `tools/tool.ts`,
      `execution/turn-tools.ts` and `execution/turn-toolbox.ts` change with it.
      The rest of the unmarked agent files follow: `engine.ts`,
      `session/replay.ts` (casts), `wisp/content.ts` and `wisp/dungeon-loot.ts` ([#377](https://github.com/fedeya/wisp-ai/pull/377)).
- [ ] The agent's [target structure](#appsagentsrc), one PR per item, in this
      order. Each move also updates the paths and links to its files in `docs/`
      and `.agents/skills/`.
  - [ ] The imports that tie `host/` to `tools/` and `wisp/`: `ToolStub` and
        `ToolStubOutcome` move into `host/engine-config.ts`, `SKILL` into
        `tools/tool.ts`, and `readContent` in `wisp/content.ts` applies the
        default `contentRoot`, so `host/agent-config.ts` stops importing it.
        Both readers of the root, `wisp/wisp-agent.ts` and
        `scripts/engine/content.ts`, already go through `readContent`.
  - [ ] Move-only: `tools/turn-tools.ts` and `tools/turn-toolbox.ts` to
        `execution/`, and `host/`'s ports and settings to `contract/` and
        `config/`. Only the memory port does more than move: it joins its
        schemas in `contract/memory.ts`.
  - [ ] `execution/engine-errors.ts` splits into `contract/errors.ts`,
        `models/errors.ts` and `execution/errors.ts`. No cycle is left after
        it, so `tests/agent-layers.test.ts` lands with it and enforces the
        whole folder order, not only the absence of cycles: a folder of
        `apps/agent/src` imports only the folders to its left, folders on one
        level don't import each other, and `import type` and the catalog's
        `@wisp/agent/...` imports count. It has no baseline.
  - [ ] Move-only: the MCP files to `integrations/mcp/`.
  - [ ] The doors, one PR each, with every consumer (rule 8). The first removes
        `./tools`, which nothing imports.
  - [ ] `Game` and `Memory` fail with `HostError` instead of `Error`, and the
        server's implementations and the eval harness map their failures. It
        gets its own PR because the text the model reads for a failure can
        change.

### 7. Scripts and game data

Independent of the other phases; these PRs can run in parallel.

- [x] Release scripts on `effect/cli`, `ChildProcess`, `FileSystem`, `Config`
      and `HttpClient`: versions, notes, promotion and the manifest, with the
      shared helpers [#350](https://github.com/fedeya/wisp-ai/pull/350); the addon version, release inputs, finalize and web
      refresh [#351](https://github.com/fedeya/wisp-ai/pull/351). `curseforge.yml` calls the addon version script's
      `version` and `stamp` subcommands instead of `node -e`, and the
      release-inputs and revalidate jobs set up the workspace.
- [x] Build and staging scripts [#359](https://github.com/fedeya/wisp-ai/pull/359). `.github/actions/setup-simulator` runs
      `node scripts/simulator/verify.ts`, and `build-desktop` interrupts the
      other half when the engine build or the native compile fails.
- [x] Verify and smoke scripts [#361](https://github.com/fedeya/wisp-ai/pull/361). `verify-installer` notices a server
      killed by a signal, and the release workflow's publish job installs the
      release tools in `.release-tools`. `scripts/` now has no scoreboard
      pattern but two allowed ones: `engine/content.ts`'s `Effect.run*` for the
      packaged engine's plain-JavaScript entry, and the esbuild adapter.
- [x] `@wisp/game-data`: `effect/cli`, `HttpClient` for wago.tools, and its JSON
      inputs decoded with `Schema` ([#326](https://github.com/fedeya/wisp-ai/pull/326)); the tables on `Csv` with a row schema per
      dataset [#366](https://github.com/fedeya/wisp-ai/pull/366) (phase 9).
- [x] Functions that threw their expected failures say so in their type. Pure
      codecs return a `Result`: the addon wire codecs in `@wisp/wow-bridge`
      (`mailbox.ts` [#395](https://github.com/fedeya/wisp-ai/pull/395), `downlink.ts` [#397](https://github.com/fedeya/wisp-ai/pull/397), with `protocol.ts` decoding
      messages with `Schema` [#398](https://github.com/fedeya/wisp-ai/pull/398)) and the simulation's equipment rules
      [#402](https://github.com/fedeya/wisp-ai/pull/402). The game-data Lua writer [#392](https://github.com/fedeya/wisp-ai/pull/392) and zip reader [#393](https://github.com/fedeya/wisp-ai/pull/393) return
      Effects that fail with a `Schema.TaggedError`. `packages/wow-bridge` has no
      `throw`, `try` or `JSON.parse` left.
- [ ] One helper for the case-insensitive Windows names: `scripts/environment.ts`
      and `apps/agent/src/config/environment.ts` each walk the `ConfigProvider`
      for them.

The scripts' failure output is now Effect's report on stderr (exit 1 as
before), a malformed manifest or `build.json` fails with a Schema message, and
usage errors print `effect/cli`'s help.

### 8. Desktop UI (optional)

- [x] Spike `@effect/atom-react` with `AtomHttpApi` on the Routines page, then
      decide whether it replaces Zustand and the `useEffect` loaders.
      **Decision (2026-11-28): defer until phase 4's `HttpApi` lands.**
      `@effect/atom-react` 4.1.3 matches the effect pin, and the atom core ships
      in `effect/reactivity` (`Atom`, `AsyncResult`, `AtomHttpApi`). But the
      Routines page loads nothing of its own: it reads the global status that
      `desktop-controller.ts` polls every 3 seconds. `AtomHttpApi` needs the
      Desktop API's `HttpApi`, and a prototype added 19 kB gzip and made
      `App.test.tsx` need asynchronous queries and a per-test registry. Until
      then React and Zustand stay; the server calls, `work()` and the status
      poll move onto Effect at the store's boundary, with the poll as a
      scheduled fiber the store owns. After phase 4, spike again with the real
      `AtomHttpApi`, starting with a per-test `RegistryProvider` helper.
- [x] The interim step of that decision: the store's server and native calls,
      `work()`, the 3 s status poll and the `desktop-error` listener run as
      Effects on one runtime the store owns [#381](https://github.com/fedeya/wisp-ai/pull/381), and `Updates` and the
      updater window run their polls, checks and `update-progress` listener as
      fibers in a runtime each component owns [#382](https://github.com/fedeya/wisp-ai/pull/382). Disposing a session or
      unmounting interrupts them, so an operation in flight stops instead of
      finishing with its store updates dropped. Left as they are: the feedback
      and copy-feedback timers, the components' own async calls
      (`StartupSettings`, `TelemetrySettings`, `ConnectionEditor`, `McpForm`,
      `native-shell.ts`, `onboarding-telemetry.ts`) and the Promise transports
      under them (`api/index.ts`, `api/server-request.ts`, `api/desktop.ts`),
      which phase 4 replaces.

### 9. Deferred behavior changes

Changes a migration PR found worth making but left out to stay a pure
migration. Each lands in its own PR after its module is migrated, with a release
note when players can notice it. A migration PR that leaves one out lists it in
its description; it is added here, with a link to that PR, after the PR merges.

- [x] Simulator: decode the pinned data files (`classes.json`, `items.json`,
      `manifest.json`) and the CLI's `output.json` with `Schema` instead of
      `JSON.parse` into loose types, so malformed data fails with a typed error
      instead of reaching the simulation ([#333](https://github.com/fedeya/wisp-ai/pull/333)).
- [x] Game data: parse wago.tools tables with `effect/encoding`'s `Csv`, which
      strips a BOM, fails on stray quotes and keeps `""`-only lines where the
      current parser does not, and decode table rows with `Schema` instead of the
      `num`/`str` helpers ([#326](https://github.com/fedeya/wisp-ai/pull/326), done in [#366](https://github.com/fedeya/wisp-ai/pull/366)). The generated files are
      byte-identical; a malformed table now fails generation with a
      `TableReadError` naming the table, record and column.
- [x] TheWoWDB: decode responses into typed schemas instead of checking unknown
      JSON with `Schema.is`; the record the agent receives may then lose the
      source's key order ([#316](https://github.com/fedeya/wisp-ai/pull/316), done in [#372](https://github.com/fedeya/wisp-ai/pull/372)).
- [x] ChatGPT sign-in: bound the id token's length before verifying it, as
      `effect/jose` advises, and decode the model catalog strictly instead of
      dropping fields of the wrong type ([#329](https://github.com/fedeya/wisp-ai/pull/329), done in [#369](https://github.com/fedeya/wisp-ai/pull/369)). The bound is 16 KiB,
      and a malformed catalog entry is skipped with a warning while the rest stay.
- [x] Desktop IPC: decode each native command's reply with a schema; `desktop()`
      decodes `desktop_info` only and trusts the caller's type for the rest
      ([#336](https://github.com/fedeya/wisp-ai/pull/336), done in [#375](https://github.com/fedeya/wisp-ai/pull/375), with the replies in `@wisp/protocol/native-commands`).
- [x] MCP manager: decode the saved MCP configuration and its env secret with
      `Schema` instead of `JSON.parse` with casts; a malformed entry may then
      fail where it is accepted today ([#336](https://github.com/fedeya/wisp-ai/pull/336), done in [#374](https://github.com/fedeya/wisp-ai/pull/374)). A malformed entry is
      skipped and logged, and stays in `mcp.json` for the player to repair.
- [x] Release notes: retry transient GitHub failures when listing releases
      ([#350](https://github.com/fedeya/wisp-ai/pull/350), [#351](https://github.com/fedeya/wisp-ai/pull/351), done in [#364](https://github.com/fedeya/wisp-ai/pull/364)).
- [x] `revalidate-web` retries only transient failures, not a 401, a 403 or
      `revalidated: false` ([#350](https://github.com/fedeya/wisp-ai/pull/350), [#351](https://github.com/fedeya/wisp-ai/pull/351), done in [#365](https://github.com/fedeya/wisp-ai/pull/365)).
- [x] `finalize-release` treats only a missing release as "no feed"; any other
      failure of `gh release view nightly` fails the script ([#350](https://github.com/fedeya/wisp-ai/pull/350), [#351](https://github.com/fedeya/wisp-ai/pull/351),
      done in [#367](https://github.com/fedeya/wisp-ai/pull/367)).
- [x] Exa results: decode `title`, `text` and `highlights` with typed schemas
      instead of `Schema.Unknown` and `Predicate` checks ([#343](https://github.com/fedeya/wisp-ai/pull/343), done in
      [#368](https://github.com/fedeya/wisp-ai/pull/368)). A result with a field of the wrong type is dropped whole.
- [x] `resolveWebSearch` returns an Effect that fails with
      `InvalidWebSearchQuery`, which moved to `@wisp/protocol/search`, instead of
      throwing ([#343](https://github.com/fedeya/wisp-ai/pull/343), done in [#370](https://github.com/fedeya/wisp-ai/pull/370)).
- [x] Web fetch: resolve host names with `effect/net/Dns` (`NodeDns.layer`)
      instead of the `node:dns` adapter ([#355](https://github.com/fedeya/wisp-ai/pull/355), done in [#376](https://github.com/fedeya/wisp-ai/pull/376)). The model now
      reads `NotFound: Dns.lookup (host)` instead of
      `getaddrinfo ENOTFOUND host`, and a name with no address is a lookup
      failure, not an unsafe destination.
- [ ] Settings: write `config.local.json` encoded with its own schema instead of
      the saved object through `Record(String, Unknown)`; its keys then follow
      the schema's field order instead of the order they were first saved in
      ([#341](https://github.com/fedeya/wisp-ai/pull/341)).
- [ ] JSON settings files: accept a UTF-8 byte order mark. They are read like
      Node's `readFile(file, 'utf8')`, which keeps it, so the file fails to
      parse ([#341](https://github.com/fedeya/wisp-ai/pull/341)). The tests that pin the failure change with
      it: `search.json` in `web-search.test.ts` [#343](https://github.com/fedeya/wisp-ai/pull/343), the telemetry file in
      `usage.test.ts` [#353](https://github.com/fedeya/wisp-ai/pull/353), and `platform/json-file.test.ts`.
- [ ] Tool schemas: drop `effectToolInput`'s `layout: 'zod'`, now that every
      family is on `Schema`, and send the model Effect's own JSON Schema. The shim
      rewrites it as zod wrote it: zod's keyword order, `properties: {}` on every
      object without properties, and no `additionalProperties: true`. One
      deliberate snapshot update, checked against the evals. It also removes
      `Const`, `DiscriminatedUnion` and the `zodJsonSchemaKey` marker in
      `contract/tool-inputs.ts`, the `const` and `oneOf` rewrites in
      `zodLayoutObject`, and the other zod wording there (`StringRecord`,
      `KeyedRecord`, `Described`) ([#346](https://github.com/fedeya/wisp-ai/pull/346), [#352](https://github.com/fedeya/wisp-ai/pull/352), [#356](https://github.com/fedeya/wisp-ai/pull/356), [#363](https://github.com/fedeya/wisp-ai/pull/363)).
- [ ] Repositories (proposed in [#307](https://github.com/fedeya/wisp-ai/pull/307); the stores moved in [#384](https://github.com/fedeya/wisp-ai/pull/384)):
  - [ ] The startup read of chats takes `BEGIN IMMEDIATE`; every write
        transaction already does, and the read stays deferred.
  - [ ] Rows are validated against their schemas when read, and a damaged row
        fails with `CorruptRecord`.
  - [ ] The legacy JSON import (`importProductData`) runs once as a startup step
        instead of lazily in every store method.
  - [ ] Panels are read from SQLite on every call instead of an in-memory copy.
  - [ ] The routine scheduler ticks on `Schedule.fixed('3 seconds')`; it uses
        `Schedule.windowed` today, the windows `setInterval` fired in ([#383](https://github.com/fedeya/wisp-ai/pull/383)).
  - [ ] `migrations/product-json.ts` moves off `JSON.parse` and `node:crypto`
        (`Digest`), which can reject legacy files it accepts today ([#384](https://github.com/fedeya/wisp-ai/pull/384)).
- [ ] Capabilities: keep the capability state in a `SubscriptionRef`, and
      publish the agent's file and call `changed()` from one subscriber instead
      of the explicit `publish` calls and the before and after comparisons in
      the packet receiver and the health check. It changes when the addon and
      the agent hear about a change ([#360](https://github.com/fedeya/wisp-ai/pull/360)).
- [ ] Model connections: decode a provider's discovery body strictly, per
      provider, instead of reading each listed model through lenient fields,
      and keep the connection state in a `SubscriptionRef`, so the catalog
      refreshes when connections change rather than after each account
      operation ([#371](https://github.com/fedeya/wisp-ai/pull/371)).
- [ ] Simulation: `StringRecord` keeps an own `__proto__` key that zod dropped.
      Nothing reaches it today, because WoWSims requests have no such field
      ([#356](https://github.com/fedeya/wisp-ai/pull/356)).
- [ ] Reply presentation: a reference keyed `toString`, `valueOf` or
      `hasOwnProperty` is rejected as "already identifies something else",
      because `validatePresentation` reads a plain object through its
      prototype; check own keys or use a `Map`, as the legacy reader does
      ([#400](https://github.com/fedeya/wisp-ai/pull/400)).
- [ ] Reply presentation: say what happened instead of the DOM abort wordings
      the model reads today, "The operation was aborted due to timeout" and "This
      operation was aborted" ([#400](https://github.com/fedeya/wisp-ai/pull/400)).
- [ ] Transport: a duplicated downlink helper line in `AddOns.txt` still kills
      the background fiber that reaches `writeControl` (the poll loop, the
      control loop or a folder watcher). Fail with `MailboxError` instead, so
      `repairControl` logs it and keeps polling ([#395](https://github.com/fedeya/wisp-ai/pull/395)).
- [ ] Desktop import: `storageError` picks the storage-layer error tags from a
      fixed list to show the driver's message, so a new tag would show its own
      text; decide whether Desktop should show Wisp's own text for storage
      failures ([#384](https://github.com/fedeya/wisp-ai/pull/384)). `stopPreviousBridge` finds "nothing listens" by
      matching `fetch failed` on the transport error, where a typed check on
      the reason would be sturdier, and a `/stop` that times out still reads
      "The operation was aborted due to timeout" ([#379](https://github.com/fedeya/wisp-ai/pull/379)).
- [ ] `apps/server/scripts/migrate-replies.ts` opens the chat repository through
      `Effect.runPromise`; move it onto `effect/cli` like the other scripts
      ([#384](https://github.com/fedeya/wisp-ai/pull/384)).
- [ ] Model errors: `normalizeModelError` rebuilds a failed model response with
      its `retry-after`, but the server's own reading of ChatGPT's error bodies
      (title completions in `models/connections.ts`, web search in
      `integrations/search/responses.ts`) redacts the message and rebuilds no
      response; check whether either caller should back off on it ([#377](https://github.com/fedeya/wisp-ai/pull/377)).

## Done

- The scoreboard reads zero for `zod`, Hono, Node I/O imports, timers,
  `process.env` and `new Promise` in every workspace in scope; `Effect.run*`
  remains only in entry points and SDK callbacks, and `Effect.tryPromise` only
  in adapters.
- Every migrated workspace is under the restricted-imports rule.
- Every workspace compiles with `noUncheckedIndexedAccess`, `noImplicitOverride`,
  `noImplicitReturns` and `noFallthroughCasesInSwitch`, and the type-aware lint
  rules above are errors repo-wide.

## Working in parallel

Migration PRs run in parallel when they rewrite different files. A few lines of
overlap in `apps/server/src/runtime.ts` (a layer added to `ServerServices`, an
adapter) are fine: the PR that merges second merges `main` and resolves them.
Only rewrites of the composition root itself (phase 5) go one at a time. The
scoreboard test fails only when a count rises above the baseline, so PRs don't
lower the baseline; it is lowered with `pnpm --filter @wisp/tests effect:baseline`
after they merge. A PR that has to raise a count honestly (an adapter's
`Effect.run*`, a new `throw` the code needs) raises it in its own diff and says
why.

## Writing a migration PR

1. Read `node_modules/effect/AGENTS.md` and the matching reference in
   [`.agents/skills/effect/references/`](../.agents/skills/effect/references/).
2. Convert the module (its own zod schemas included) and all its consumers,
   delete the old code path, and put the module in its
   [target folder](#target-structure).
3. Move its tests to `@effect/vitest`, with test layers instead of partial
   dependency objects.
4. Start each of the module's files with `// @effect-migrated`.
   `tests/effect-migrated.test.ts` fails while a marked file has any of the
   scoreboard's patterns; an allowance names the patterns and a reason, such as
   `// @effect-migrated allow=effectPromises: adapter around the MCP SDK`.
   Check files with `pnpm --filter @wisp/tests effect:audit <files...>`, and
   extend the restricted-imports rule to the folder if it is clean now.
5. Leave the checkboxes above alone, and don't lower
   `tests/effect-migration-baseline.json`: both are updated after the PR merges.
6. If you left a behavior change out, list it in the PR description; it is
   added to [phase 9](#9-deferred-behavior-changes) after the PR merges.

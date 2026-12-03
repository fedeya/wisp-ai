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
   it turns a rejection into a defect. No workspace depends on `zod` anymore
   ([phase 1](#1-schema)); a module takes contract types and schemas from the
   contract module (`@wisp/agent/contract/...`, `@wisp/protocol/...`). A
   migrated file starts with `// @effect-migrated`,
   and `tests/effect-migrated.test.ts` fails while it still has a scoreboard
   pattern. A migrated file has no `as` casts (`as const` aside), `any`, non-null
   assertions, `@ts-ignore` comments or `JSON.parse`: fix the type, or decode
   with `Schema` (the same test runs oxlint's type-aware rules on it).
2. **Leaves before the root.** Migrate platform adapters, then domain services,
   then HTTP, then the composition root (`apps/server/src/server.ts`, done in
   [phase 5](#5-composition-root)). The root is the graph of the domains'
   layers, with no `Layer.build` or `Context.get` inside it; a domain that
   migrates provides its own layer, and nothing adapts it for an unmigrated
   consumer in the root.
3. **Services by default.** Anything with dependencies, state or a lifecycle is
   a `Context.Service` with a layer (`Layer.effect` returning `Service.of(...)`)
   and `Effect.fn('Service.operation')` methods. Factories that take a bag of
   callbacks (`createX({ changed, saveChats, ... })`) are not used.
4. **Observable state, not callbacks.** Shared state lives in a service backed
   by `SubscriptionRef`. Whatever reacts to it (the addon snapshot publisher,
   chat persistence) subscribes to its changes; nothing calls `changed()`. A
   command that has to finish before the caller goes on is a port, not a
   subscription: the turn runner's `ReplyPublisher.publishNow` (implemented by
   `SnapshotPublisher.flush`) is awaited, because a subscriber could publish
   after the next engine event replaced the preview it was meant to show
   ([#422](https://github.com/fedeya/wisp-ai/pull/422)).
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
   names nobody imports anymore; no compatibility aliases. The module's own
   schemas are `Schema` in the same PR; shared contract schemas live in
   `@wisp/protocol` and `@wisp/agent/contract`. A migration PR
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
   file outside it imports its private files, such domains don't import each
   other in a cycle, and the `src/` root holds only `main.ts` and `server.ts`.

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
server.ts         ServerLayer, the layer graph (was runtime.ts)
platform/         config, http-client, json-file, logger, errors, secret-vault, loopback
http/             desktop (Desktop HttpApi server)
routines/         index (Routines service), repo, scheduler, gate, api
chat/             index, repo, lifecycle, projection, history, titles, references, replies, api
session/          index: SessionState on SubscriptionRef and its change stream
game/             transport, packet receiver, snapshot publisher, item loading, the agent's Game port
turns/            agent engine wiring, turn runner, turn context, agent history and sessions
auth/             ChatGPT sign-in and its callback page, account operations
models/           connections, catalog, failures, timing, proxy handler, response stream
capabilities/     capability switches and integration availability
integrations/     one domain per external service: everloot/, mcp/, search/, simulation/
memory/  panels/  features/  telemetry/  settings/  migrations/  evals/
```

| Today                                                                             | Target                                    |
| --------------------------------------------------------------------------------- | ----------------------------------------- |
| `session-state.ts`                                                                | `session/`                                |
| `features.ts`, `telemetry.ts`, `bridge-config.ts`                                 | `features/`, `telemetry/`, `settings/`    |
| `reply/*`                                                                         | `chat/` (ends the `chat` ↔ `reply` cycle) |
| `agent/turn-runner.ts`, `agent-history.ts`, `agent-session.ts`, `chat/context.ts` | `turns/`                                  |
| `integrations/capabilities.ts`, `integrations/integration-state.ts`               | `capabilities/`                           |
| `integrations/thewowdb.ts`                                                        | `integrations/thewowdb/`                  |
| `routines/routine-store.ts`, `chat/chat-record.ts` and other prefixed files       | Role names in their domain (`repo.ts`, …) |

Already moved: `session/` [#378](https://github.com/fedeya/wisp-ai/pull/378), `features/` [#354](https://github.com/fedeya/wisp-ai/pull/354), `telemetry/` [#353](https://github.com/fedeya/wisp-ai/pull/353),
`capabilities/` [#360](https://github.com/fedeya/wisp-ai/pull/360), `turns/` ([#383](https://github.com/fedeya/wisp-ai/pull/383), [#384](https://github.com/fedeya/wisp-ai/pull/384)), `integrations/search/`
[#343](https://github.com/fedeya/wisp-ai/pull/343) and `integrations/mcp/` [#362](https://github.com/fedeya/wisp-ai/pull/362), `reply/*` into `chat/replies/` ([#394](https://github.com/fedeya/wisp-ai/pull/394),
[#396](https://github.com/fedeya/wisp-ai/pull/396), [#400](https://github.com/fedeya/wisp-ai/pull/400)), `migrations/` and `evals/` ([#379](https://github.com/fedeya/wisp-ai/pull/379), [#380](https://github.com/fedeya/wisp-ai/pull/380)); `application-database.ts`
is deleted [#384](https://github.com/fedeya/wisp-ai/pull/384). `http/` and each domain's `api.ts` ([#414](https://github.com/fedeya/wisp-ai/pull/414)); the agent server and
`loopback-server.ts` are deleted, and the model proxy is `models/proxy.ts` ([#427](https://github.com/fedeya/wisp-ai/pull/427)). The domain
cycles are gone: `session/` owns the chat and model shapes a session holds
([#424](https://github.com/fedeya/wisp-ai/pull/424)) and the agent's host-call helpers ([#439](https://github.com/fedeya/wisp-ai/pull/439)), `telemetry/` the model failure kinds
([#440](https://github.com/fedeya/wisp-ai/pull/440)), and each domain announces its changes instead of calling the snapshot
publisher ([#422](https://github.com/fedeya/wisp-ai/pull/422), [#425](https://github.com/fedeya/wisp-ai/pull/425)). Doors: `#/integrations/mcp` ([#431](https://github.com/fedeya/wisp-ai/pull/431)), `#/game` ([#432](https://github.com/fedeya/wisp-ai/pull/432)),
`#/models` ([#433](https://github.com/fedeya/wisp-ai/pull/433)), `#/chat` ([#434](https://github.com/fedeya/wisp-ai/pull/434)), `#/memory` ([#474](https://github.com/fedeya/wisp-ai/pull/474)), `#/panels`
([#475](https://github.com/fedeya/wisp-ai/pull/475)) and `#/routines` ([#476](https://github.com/fedeya/wisp-ai/pull/476)). Gear search and item sources are `integrations/everloot/`, behind
`#/integrations/everloot` ([#492](https://github.com/fedeya/wisp-ai/pull/492)). The root's `errors.ts` and `logger.ts` are in `platform/`
([#458](https://github.com/fedeya/wisp-ai/pull/458)), `account-operations.ts` is `auth/accounts.ts` ([#460](https://github.com/fedeya/wisp-ai/pull/460)), and `runtime.ts` is `server.ts` with
`runtime-resources.ts` deleted ([#465](https://github.com/fedeya/wisp-ai/pull/465), [#467](https://github.com/fedeya/wisp-ai/pull/467)). `agent/agent-session.ts` and `chat/context.ts` have not
reached `turns/` yet: `context.ts` stays in `chat/` until `characterProfile` is split out of it, because
`chat/` and the packet receiver import it and `turns/` imports `#/chat`.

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
carry in `contract/`. `Game` and `Memory` fail with `HostError` like every other
port ([#444](https://github.com/fedeya/wisp-ai/pull/444)). The package had 24 single-file exports besides
`./contract/*`: `./memory`, `./agent-memory` and `./memory-history` were a port,
the memory slots the tools use and an in-memory history store, and nothing
imported `./tools`. They are the doors below now
([#449](https://github.com/fedeya/wisp-ai/pull/449) to [#456](https://github.com/fedeya/wisp-ai/pull/456)).

```text
engine.ts      AgentEngine and its layer
contract/      what the agent needs from its host: each port, the data it carries, HostError
config/        the agent's own settings: AgentConfig, environment variables, capability switches
session/       the session log, with its HistoryStore port
models/        providers, reasoning, context windows, tool support, session models, ModelError
integrations/  mcp/ (connections, manager, MCP tools, Everloot), thewowdb/ (the catalog client) and web/ (fetch, tunnel, impit)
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
  the server, as `contract/model-errors.ts` did once the server's proxy
  normalized failed model responses ([#549](https://github.com/fedeya/wisp-ai/pull/549)).
  `recordContextUsage` stays: the server and the evals both read the agent's
  usage events with it.
- **One door per area.** The package exports `./engine`, `./contract/*`,
  `./config`, `./models` (built to `dist/`, as today, for the installed
  bridge), `./mcp`, `./tool` and `./content`. The catalog reaches the tool API
  only through `@wisp/agent/tool`, and integration tests use the same doors.

| Before                                                                                         | Target                                                                     |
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
| `contract/model-errors.ts`                                                                     | The server: `platform/errors.ts` and `models/model-errors.ts`              |
| 24 single-file exports besides `./contract/*`                                                  | The doors above                                                            |

`errorText` goes with `HostError` rather than to `tools/`, because
`integrations/web/` uses it and `tools/` imports `integrations/`. Already
moved: the turn's tool assembly to `execution/`, `host/` to `contract/` and
`config/` ([#436](https://github.com/fedeya/wisp-ai/pull/436), [#437](https://github.com/fedeya/wisp-ai/pull/437)), the errors to the folders that own
them [#438](https://github.com/fedeya/wisp-ai/pull/438), and the MCP files to `integrations/mcp/`
[#441](https://github.com/fedeya/wisp-ai/pull/441), and `Game` and `Memory` fail with `HostError`
[#444](https://github.com/fedeya/wisp-ai/pull/444), and the 24 single-file exports became the doors
([#449](https://github.com/fedeya/wisp-ai/pull/449) to [#456](https://github.com/fedeya/wisp-ai/pull/456)), and `contract/model-errors.ts` to the server
[#549](https://github.com/fedeya/wisp-ai/pull/549); [phase 6](#6-agent) lists the PRs.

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
- [x] Stricter compiler, one workspace at a time: `noUncheckedIndexedAccess` is
      on in `protocol`, `db` and `releases` ([#327](https://github.com/fedeya/wisp-ai/pull/327)), `apps/agent` ([#328](https://github.com/fedeya/wisp-ai/pull/328)), `scripts` ([#332](https://github.com/fedeya/wisp-ai/pull/332)),
      `wow-bridge` ([#337](https://github.com/fedeya/wisp-ai/pull/337)), `game-data` ([#338](https://github.com/fedeya/wisp-ai/pull/338)), `tests` ([#342](https://github.com/fedeya/wisp-ai/pull/342)), `apps/desktop` ([#344](https://github.com/fedeya/wisp-ai/pull/344))
      and `apps/server` (its source in [#502](https://github.com/fedeya/wisp-ai/pull/502), the chat and reply tests in [#504](https://github.com/fedeya/wisp-ai/pull/504), the simulator and the
      remaining tests in [#507](https://github.com/fedeya/wisp-ai/pull/507), and the option itself in [#511](https://github.com/fedeya/wisp-ai/pull/511)). It now lives in
      `tsconfig.base.json`, so every workspace that extends the base has it;
      `apps/desktop/src/tsconfig.json` does not extend the base and keeps its own.
- [x] `noImplicitOverride`, `noImplicitReturns` and `noFallthroughCasesInSwitch`
      are on in `tsconfig.base.json` ([#339](https://github.com/fedeya/wisp-ai/pull/339), [#337](https://github.com/fedeya/wisp-ai/pull/337), [#338](https://github.com/fedeya/wisp-ai/pull/338), [#344](https://github.com/fedeya/wisp-ai/pull/344),
      [#348](https://github.com/fedeya/wisp-ai/pull/348)), and no workspace that extends it repeats them.
      `apps/desktop/src/tsconfig.json` and `apps/web/tsconfig.json` do not extend
      the base, so they keep their own.
- [x] Every rule at `warn` is ratcheted: `tests/lint-baseline.test.ts` fails
      when its count in a workspace rises above `tests/lint-baseline.json`, which
      is lowered with `pnpm --filter @wisp/tests lint:baseline` after merging,
      and the rule goes to `error` at zero ([#406](https://github.com/fedeya/wisp-ai/pull/406)). The seven rules that had no
      findings left are errors ([#404](https://github.com/fedeya/wisp-ai/pull/404)). `import/no-namespace` is off, with its
      reason in `oxlint.config.ts`: `AGENTS.md` asks for namespace imports at
      composition points ([#417](https://github.com/fedeya/wisp-ai/pull/417)). The type-aware rules read the built `dist` of
      `@wisp/protocol`, `@wisp/wow-bridge` and `@wisp/agent`, so `lint:baseline`
      builds them first, the ratchet test fails when one is missing, and the CI lint job runs
      `turbo run build --filter=@wisp/tests^...` before `pnpm lint` ([#411](https://github.com/fedeya/wisp-ai/pull/411)).
- [x] The type-aware lint rules (`no-unsafe-*`, `no-unsafe-type-assertion`,
      `consistent-type-assertions`, `no-non-null-assertion`, `no-explicit-any`) are
      errors repo-wide. Their findings went to zero in `packages/wow-bridge` ([#416](https://github.com/fedeya/wisp-ai/pull/416)),
      `tests/addon` ([#418](https://github.com/fedeya/wisp-ai/pull/418)), `apps/agent` ([#419](https://github.com/fedeya/wisp-ai/pull/419), [#471](https://github.com/fedeya/wisp-ai/pull/471), [#573](https://github.com/fedeya/wisp-ai/pull/573)),
      `apps/desktop` and `packages/db` ([#459](https://github.com/fedeya/wisp-ai/pull/459), [#573](https://github.com/fedeya/wisp-ai/pull/573)), `scripts` ([#574](https://github.com/fedeya/wisp-ai/pull/574)),
      `apps/web` ([#575](https://github.com/fedeya/wisp-ai/pull/575)), `tests` ([#576](https://github.com/fedeya/wisp-ai/pull/576)) and `apps/server` ([#577](https://github.com/fedeya/wisp-ai/pull/577)). The
      same PR made errors of the six other warn rules that had no findings left,
      as in [#404](https://github.com/fedeya/wisp-ai/pull/404), except `react/exhaustive-deps`, which still has one in
      `apps/web`.
- [x] Mark the files that are already clean with `// @effect-migrated`, so they
      cannot regress (`pnpm --filter @wisp/tests effect:audit` reports them as
      clean) ([#415](https://github.com/fedeya/wisp-ai/pull/415)). It also marked `game/addon-snapshot.ts` and
      `integrations/mcp/mcp-capabilities.ts`, which the audit reported clean
      too, and `packages/releases/src/index.ts` was marked in [#405](https://github.com/fedeya/wisp-ai/pull/405).
- [x] Extend the restricted-imports rule (no `zod`, Hono or Node I/O) to the
      agent folders that are clean now: `config/`, `models/`, `tools/`, `wisp/`
      and `integrations/mcp/` ([#412](https://github.com/fedeya/wisp-ai/pull/412), [#470](https://github.com/fedeya/wisp-ai/pull/470)). `integrations/web/` keeps its Node
      socket in `public-web-tunnel.ts`, an allowed edge. The rule covers the
      whole of `apps/server/src` too ([#500](https://github.com/fedeya/wisp-ai/pull/500)).
- [x] Count the Effect language service's warnings.
      `tests/effect-diagnostics.test.ts` typechecks each workspace and fails when
      the count of a diagnostic, such as `effect(globalErrorInEffectFailure)` for a
      failure channel typed `Error` (`packages/wow-bridge/src/game-requests.ts` has
      seven), rises above `tests/effect-diagnostics-baseline.json`. Lower the
      baseline after merging with `pnpm --filter @wisp/tests effect-diagnostics:baseline`,
      and make a diagnostic an error in `tsconfig.base.json` once it has none
      ([#501](https://github.com/fedeya/wisp-ai/pull/501)). `unstableApiUsage` is off
      there and not counted: this plan builds on `effect/unstable/*` (`HttpApi`,
      `HttpClient`, `HttpRouter`, `effect/cli`, `effect/ai`, `effect/process`) on purpose.
      Suggestions are not counted: `schemaClassMissingBrand` fires on every new tagged
      error and `schemaNumber` on every number schema, which the migration adds.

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
- [x] The remaining `zod` in `apps/server`; drop the dependency. `apps/agent`
      has none and dropped it ([#412](https://github.com/fedeya/wisp-ai/pull/412)): `ToolDefinition` takes only Schema-based
      inputs. `apps/server` lost its last four uses in `chat/events.ts`
      [#484](https://github.com/fedeya/wisp-ai/pull/484), `chat/context.ts` [#485](https://github.com/fedeya/wisp-ai/pull/485), `session/chat.ts` [#487](https://github.com/fedeya/wisp-ai/pull/487) and
      `game/packet-receiver.ts` [#495](https://github.com/fedeya/wisp-ai/pull/495), and its test helper for captured logs
      decoded with `Schema` as it dropped the dependency [#496](https://github.com/fedeya/wisp-ai/pull/496). No workspace's code
      or `package.json` has `zod` now; the lockfile keeps it only as the AI SDK
      providers' peer.

### 2. Platform adapters

- [x] App configuration on `Config` (`WISP_*` variables, app paths).
- [x] `json-file.ts` and the bridge config on `FileSystem` and `Schema`, with
      the same file formats: `platform/json-file.ts` and the `Settings` service
      for `config.local.json` ([#341](https://github.com/fedeya/wisp-ai/pull/341)). Capabilities [#360](https://github.com/fedeya/wisp-ai/pull/360), the MCP manager [#362](https://github.com/fedeya/wisp-ai/pull/362) and
      model connections [#371](https://github.com/fedeya/wisp-ai/pull/371) moved to it. The root `json-file.ts` served only
      the old desktop server; nothing imports it since phase 4 (see phase 3's
      small server files).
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
      [#353](https://github.com/fedeya/wisp-ai/pull/353). It closes with `ServerLayer`'s services, after the domain layers (turns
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
- [x] The addon snapshot publisher follows the domains' change streams instead
      of being called after each change: `CapabilitySettings`,
      `PanelRepository` and `RoutineRepository` announce a change on `changes`,
      and the root handed the streams to `SnapshotPublisher` (it follows them itself
      since [#465](https://github.com/fedeya/wisp-ai/pull/465)). This ended the
      cycles `capabilities` ↔ `game`, `turns` ↔ `game` and `mcp` → `game` →
      `capabilities` → `mcp` ([#422](https://github.com/fedeya/wisp-ai/pull/422)); [#424](https://github.com/fedeya/wisp-ai/pull/424) and [#425](https://github.com/fedeya/wisp-ai/pull/425) ended `chat` ↔ `session`, `auth` ↔
      `models` and `integrations/mcp` ↔ `capabilities`, and [#439](https://github.com/fedeya/wisp-ai/pull/439) and [#440](https://github.com/fedeya/wisp-ai/pull/440) the two cycles
      phase 4 added. `invalidate` stays for what has no stream yet: flags, the
      app update, engine readiness and the game's reports (see phase 9).
- [x] Public entry points for seven domains, so other domains import `#/<domain>`
      instead of their private files: `#/integrations/mcp` ([#431](https://github.com/fedeya/wisp-ai/pull/431)), `#/game`
      ([#432](https://github.com/fedeya/wisp-ai/pull/432)), `#/models` ([#433](https://github.com/fedeya/wisp-ai/pull/433)), `#/chat` ([#434](https://github.com/fedeya/wisp-ai/pull/434)), `#/memory` ([#474](https://github.com/fedeya/wisp-ai/pull/474)),
      `#/panels` ([#475](https://github.com/fedeya/wisp-ai/pull/475)) and `#/routines` ([#476](https://github.com/fedeya/wisp-ai/pull/476)). Imports and an `index.ts`
      each, with no behavior change; `server.ts` imports them as namespaces.
- [x] Immutable `Chat`: a chat is a readonly `Schema` value (`session/chat.ts`)
      and every change produces the next chat. `SessionState.updateChat(id, f)`
      stores it, or `stageChat` does and the packet's or turn's `commit` tells;
      the reply projection, the `chat-lifecycle` helpers, the turn runner, the
      packet receiver and the routine scheduler no longer edit a chat in place
      ([#378](https://github.com/fedeya/wisp-ai/pull/378), [#383](https://github.com/fedeya/wisp-ai/pull/383), done in [#487](https://github.com/fedeya/wisp-ai/pull/487)). `TurnRunner.run` returns the chat as the
      turn left it, and the runner keys its turns by chat id. `commit` stays for
      what is staged and for the reply previews, which still live beside the
      chats (phase 9).
- [x] `chat/` on Effect: `chat/events.ts` takes the engine's `EngineEvent` and
      decodes the two nested shapes it reads with `Schema` ([#484](https://github.com/fedeya/wisp-ai/pull/484)); `context.ts`
      decodes the addon's readings with `Schema`, and `queryCharacterSections`
      is an Effect ([#485](https://github.com/fedeya/wisp-ai/pull/485)); `chat-model.ts` returns a `Result` that fails with
      `ModelChoiceRejected`, and `references.ts` narrows link kinds with
      `Schema.is` ([#486](https://github.com/fedeya/wisp-ai/pull/486)); `session/chat.ts` is `Schema` and the chat
      helpers return the next chat ([#487](https://github.com/fedeya/wisp-ai/pull/487)); and the reply projection is pure,
      with each turn's reply a `TurnReply` service the runner builds, whose
      presentation waiters complete through Effect and whose `flush` reads
      `Clock`, so the runner test runs on `TestClock` ([#489](https://github.com/fedeya/wisp-ai/pull/489); the follow-up Codex
      raised on [#400](https://github.com/fedeya/wisp-ai/pull/400)). Every file in `chat/` is marked. The `#/chat` door is done
      ([#434](https://github.com/fedeya/wisp-ai/pull/434)), and the preview `WeakMap` in `chat/replies/content.ts` stays
      module state [#394](https://github.com/fedeya/wisp-ai/pull/394) (phase 9). `context.ts` stays in `chat/` until `characterProfile` is
      split out of it (see the small server files below).
- [x] `game/` and its Everloot helpers on Effect: `item-loading.ts` repeats the
      read on a `Schedule` ([#491](https://github.com/fedeya/wisp-ai/pull/491)); gear search and item sources are Effects in
      `integrations/everloot/`, behind `#/integrations/everloot` ([#492](https://github.com/fedeya/wisp-ai/pull/492)); the
      agent's `Game` port refuses with a tagged `GameAccessRefused`, with the
      same texts for the model ([#493](https://github.com/fedeya/wisp-ai/pull/493)); `GameTransport` keeps its folder and
      connection scope in `Ref`s, reads its services itself and fails with
      `AddonMissing` and `WowFolderSaveFailed` ([#494](https://github.com/fedeya/wisp-ai/pull/494)); and the packet receiver
      handles each packet as an Effect decoded with `Schema`, with time from
      `Clock`, ids from `SecureRandom` and the inline diagnostic written
      through `FileSystem` ([#495](https://github.com/fedeya/wisp-ai/pull/495)). A settings reply whose `error` is not a
      string reads "Verification failed.", which the addon always sends as text.
      The `#/game` door is done ([#432](https://github.com/fedeya/wisp-ai/pull/432)).
- [x] `models/`: `model-timing.ts` is a `Stream` observer and `ModelTiming` a
      service holding the recent conversations in a `Ref`, timed on `Clock`
      ([#478](https://github.com/fedeya/wisp-ai/pull/478)); `model-failures.ts` reads a request's session from Effect
      `Headers` and has no Node I/O left ([#479](https://github.com/fedeya/wisp-ai/pull/479)); and `response-stream.ts`'s unused
      `readCompletedResponse` is deleted ([#448](https://github.com/fedeya/wisp-ai/pull/448)). The `#/models` door and its
      consumers are done ([#433](https://github.com/fedeya/wisp-ai/pull/433)), and the proxy is `models/proxy.ts` ([#427](https://github.com/fedeya/wisp-ai/pull/427)).
      `ModelFailures` is a service on `Clock` ([#490](https://github.com/fedeya/wisp-ai/pull/490)).
- [x] `models/response-stream.ts` is `platform/response-stream.ts`, marked
      `// @effect-migrated`, and web search reads its Responses stream with it
      instead of its own copy ([#561](https://github.com/fedeya/wisp-ai/pull/561)).
- [x] The small server files that were not migrated: the character profile is
      `chat/character.ts`, and `chat/context.ts` and `agent/agent-session.ts` moved
      to `turns/` ([#568](https://github.com/fedeya/wisp-ai/pull/568)); `routines/gate.ts` is a service on `Clock` ([#563](https://github.com/fedeya/wisp-ai/pull/563));
      `migrations/replies.ts` is typed and marked ([#565](https://github.com/fedeya/wisp-ai/pull/565)); and `main.ts`'s crash
      timer sleeps on `Clock` ([#567](https://github.com/fedeya/wisp-ai/pull/567)). Earlier:
      `migrations/product-json.ts` reads the legacy JSON with `Schema`, `Path` and
      `Digest` ([#531](https://github.com/fedeya/wisp-ai/pull/531)); `account-operations.ts` is `auth/accounts.ts`,
      a service on `FiberSet`, which dropped the `AccountOperations` port and its
      `Effect.tryPromise` ([#414](https://github.com/fedeya/wisp-ai/pull/414), [#460](https://github.com/fedeya/wisp-ai/pull/460)); the unused root `json-file.ts` is deleted
      ([#448](https://github.com/fedeya/wisp-ai/pull/448)); and `errors.ts` and `logger.ts` moved to `platform/` ([#458](https://github.com/fedeya/wisp-ai/pull/458)). The
      record helpers (`routines/routine-record.ts`, `panels/panel-record.ts`) go
      with row validation in phase 9. The Node HTTP server of the callback, the Desktop API
      and the eval bridge are made in `platform/loopback.ts`, the one allowed edge,
      and every loopback listener is served through its one helper
      ([#514](https://github.com/fedeya/wisp-ai/pull/514)).

### 4. HTTP

- [x] Desktop API as an `HttpApi` in `@wisp/protocol` (`desktop-api.ts`,
      replacing `desktop-routes.ts`): `HttpApiBuilder` handlers in each domain's
      `api.ts`, and `http/desktop.ts` for the listener, the bearer, `Origin` and
      body-limit middleware and `desktop.json`, on the port fallback of
      `platform/loopback.ts` ([#414](https://github.com/fedeya/wisp-ai/pull/414)). Compatible with what the Rust host uses
      (`desktop.json`, the bearer token, `/addon/transport`). Replies are encoded
      with their schema, so keys follow its order and fields it does not declare
      are no longer sent (in `/status`, each panel's `ui`, `references` and
      `updatedAt`, and an MCP server's `tokenEnv`); nothing read them. What a
      handler needs and was not a service yet came through ports that
      `runtime.ts` built in one marked adapter block (`AccountOperations`,
      `GameControl`, `SimulationCharacter`, `DesktopHost` and `McpCapabilities`);
      each is a layer in its domain now ([#460](https://github.com/fedeya/wisp-ai/pull/460), [#465](https://github.com/fedeya/wisp-ai/pull/465)). The differences from
      Hono are in phase 9.
- [x] Desktop client: `HttpApiClient` over an `HttpClient` that sends requests
      through Tauri's `server_request`, with each payload checked before IPC and
      each reply decoded; removes `hono` from Desktop ([#414](https://github.com/fedeya/wisp-ai/pull/414)). Components
      awaited Promises, so `api/index.ts` ran the client's effects until phase 8
      handed them to the store's runtime and removed `callServer`.
- [x] Agent server: the seven routes that stay the host's job became ports in
      `apps/agent/src/contract/` (`ConversationTitle`, `ReplyPresentation`,
      `Panels`, `Routines`, `Simulation`, `Database` and `WebSearch`) that the
      domains implement in process, each failing with `HostError` ([#423](https://github.com/fedeya/wisp-ai/pull/423)); the
      agent's session model and every model request go through a `ModelHost`
      port, which `models/` implements, with the model proxy on Effect and
      streaming its reply from `models/proxy.ts` ([#427](https://github.com/fedeya/wisp-ai/pull/427)). The agent's tools
      no longer read the server's URL and token, and the agent server, its token
      and port, `loopback-server.ts` and `hono` are gone from the repository's
      code. The one HTTP route left is the eval bridge's `/model/responses` on
      `HttpRouter` (`evals/bridge.ts`), which the evals reach from another
      process; there was no MCP relay to move, because the agent owns its MCP
      connections since [#362](https://github.com/fedeya/wisp-ai/pull/362). `contract/agent-rpc.ts` keeps `selectedModel`,
      `MODEL_SESSION_HEADER` and `ModelHost`. `contract/model-errors.ts` moved to
      the server with `normalizeModelError`, which its proxy runs now
      ([#549](https://github.com/fedeya/wisp-ai/pull/549)). `refused` and `HostOperationError`
      stay in `errors.ts` for the Desktop handlers.

### 5. Composition root

- [x] The server's internal "bridge" names became "server", before the root
      was rewritten, as [#421](https://github.com/fedeya/wisp-ai/pull/421) did for the Desktop and [#429](https://github.com/fedeya/wisp-ai/pull/429) and [#430](https://github.com/fedeya/wisp-ai/pull/430) for
      the messages players read ([#445](https://github.com/fedeya/wisp-ai/pull/445)): `bridgeLogging`, `stopPreviousBridge`,
      `runBridgeEffect` in `tests/capture-logs.ts`, comments, and the log texts
      "Bridge shutdown failed" and "Bridge cleanup failed", which players read in
      Diagnostics. Kept: log `event` keys and `component: 'bridge'` values, the
      names on disk (`bridge.pid`, `bridge.log`, `bridge-stop-requested`), wire
      fields such as `bridgeVersion`, the eval bridge, and `@wisp/wow-bridge`,
      the addon's transport.
- [x] The composition root: `runtime.ts` is `server.ts`, one `ServerLayer` that
      `main.ts` launches with `Layer.launch` under `NodeRuntime.runMain`, and
      shutdown follows the layer graph. It landed as a stack of five PRs:
      `errors.ts` and `logger.ts` moved to `platform/` ([#458](https://github.com/fedeya/wisp-ai/pull/458)); account
      operations became the `AccountOperations` service in `auth/`, with
      `platform/lifecycle.ts` holding the stopping latch ([#460](https://github.com/fedeya/wisp-ai/pull/460)); the session,
      capabilities and MCP policy are read as Effects, so `runSync` left the
      root ([#463](https://github.com/fedeya/wisp-ai/pull/463)); the game transport, packet receiver, snapshot publisher,
      engine and turn runner, agent ports, routine scheduler, chat persistence,
      MCP capabilities and the Desktop API's ports became layers in their
      domains ([#465](https://github.com/fedeya/wisp-ai/pull/465)); and the root composes them ([#467](https://github.com/fedeya/wisp-ai/pull/467)). `startup()`,
      `RuntimeResources`, `releaseRuntimeResource`, `makeServer`, `startServer`,
      `Effect.uninterruptible`, `runPromiseWith`, the marked adapter block of
      ports and `agentPorts` are deleted, and `runtime-resources.ts` with them.
      The root has no `Layer.build` or `Context.get`, and
      `tests/domain-boundaries.test.ts` checks its imports like every other
      file's ([#468](https://github.com/fedeya/wisp-ai/pull/468)). Startup follows the graph, so independent layers build
      concurrently, and a startup interrupted part of the way closes the layers
      that started. Left, outside the root: `main.ts`'s crash timer (phase 3's
      small server files) and the engine's Promise API (phase 9).

### 6. Agent

- [x] `process.env` on `Config` (`WISP_AGENT_CONTENT`, `WOW_CAPABILITIES_FILE`,
      `WISP_ENGINE_EXECUTABLE`, and the MCP passthrough variables and
      `tokenEnv`) [#345](https://github.com/fedeya/wisp-ai/pull/345). An `AgentConfig` service reads the static settings
      once; `config/environment.ts` matches Windows names without regard to case.
      The default `ConfigProvider` copies `process.env` once, at the first
      `Config` read. The two reads left in `agent-rpc.ts` (the server's URL and
      token fallbacks) went with phase 4's direct calls ([#423](https://github.com/fedeya/wisp-ai/pull/423)).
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

- [x] The MCP adapter and manager, as the spike decided. `integrations/mcp/connection.ts` is
      the one thin Effect adapter around the SDK, with Wisp-owned schemas for
      tools and results and a tagged `McpConnectionError` [#358](https://github.com/fedeya/wisp-ai/pull/358). `McpManager`
      is a service whose layer owns a `ScopedCache` of connections, with its
      storage a host port (`McpStorage`) that the server implements [#362](https://github.com/fedeya/wisp-ai/pull/362). An
      open nobody waits for anymore is cancelled, the connections close with
      `ServerLayer` (after the domain layers), and the SSE event stream
      request no longer carries `redirect` (no profile uses SSE with it).
- [x] The agent's turn loop, session history and the small contract and tool
      helpers around them on Effect and Schema [#377](https://github.com/fedeya/wisp-ai/pull/377). The session log is two
      services: `HistoryStore`, the persistence port the server implements, and
      `SessionHistory`, which decodes the rows for the engine.
      `normalizeModelError` is an Effect; its one caller, the AI SDK `fetch`
      callback in `connection-model.ts`, runs it until the server's proxy
      normalizes failed responses (phase 9).
- [x] Agent tools: `ToolDefinition.execute` returns an Effect, and a bound
      `ToolContext` makes `gameAccess` and `runEffect` required, so `runGame` in
      `tools/game-tool.ts` has no missing-context branch and its `throw` goes
      ([#410](https://github.com/fedeya/wisp-ai/pull/410)). The 44 tool files, `game-tool.ts`, `turn-toolbox.ts` and
      `dungeon-loot.ts` are migrated, tool failures reach the model with the
      same messages, and a call past its budget is still interrupted. The zod
      branch of `ToolDefinition` and its handling in `turn-tools.ts` went with
      `zod` in `apps/agent` ([#412](https://github.com/fedeya/wisp-ai/pull/412)); `tools/tool.ts` keeps `any` defaults on
      `ToolDefinition` (phase 9).
- [x] The agent files that were not migrated: `session/replay.ts` checks the
      stored content parts with a `Schema` instead of a cast ([#471](https://github.com/fedeya/wisp-ai/pull/471));
      `wisp/content.ts` reads through `FileSystem` and `Path` and fails with a
      tagged `InvalidSkill` ([#472](https://github.com/fedeya/wisp-ai/pull/472)); `models/connection-model.ts` is an Effect
      with typed transport failures, which runs only inside the AI SDK's two
      callbacks ([#481](https://github.com/fedeya/wisp-ai/pull/481)); and `engine.ts`'s `make` is a scoped Effect the host's scope
      owns, with no `ManagedRuntime` or `new Promise` ([#482](https://github.com/fedeya/wisp-ai/pull/482)). What is left in
      `apps/agent` (15 scoreboard patterns) are allowed edges. The engine answers a
      turn with a `Stream` ([#523](https://github.com/fedeya/wisp-ai/pull/523)), and `normalizeModelError` moved to the server's
      proxy ([#549](https://github.com/fedeya/wisp-ai/pull/549)).
- [x] The agent's [target structure](#appsagentsrc), one PR per item, in this
      order. Each move also updates the paths and links to its files in `docs/`
      and `.agents/skills/`.
  - [x] The imports that tie `host/` to `tools/` and `wisp/`: `ToolStub` and
        `ToolStubOutcome` move into `host/engine-config.ts`, `SKILL` into
        `tools/tool.ts`, and `readContent` in `wisp/content.ts` applies the
        default `contentRoot`, so `host/agent-config.ts` stops importing it.
        Both readers of the root, `wisp/wisp-agent.ts` and
        `scripts/engine/content.ts`, already go through `readContent`
        ([#436](https://github.com/fedeya/wisp-ai/pull/436)).
  - [x] Move-only: `tools/turn-tools.ts` and `tools/turn-toolbox.ts` to
        `execution/`, and `host/`'s ports and settings to `contract/` and
        `config/`. Only the memory port does more than move: it joins its
        schemas in `contract/memory.ts` ([#437](https://github.com/fedeya/wisp-ai/pull/437)).
  - [x] `execution/engine-errors.ts` splits into `contract/errors.ts`,
        `models/errors.ts` and `execution/errors.ts`. No cycle is left after
        it, so `tests/agent-layers.test.ts` lands with it and enforces the
        whole folder order, not only the absence of cycles: a folder of
        `apps/agent/src` imports only the folders to its left, folders on one
        level don't import each other, and `import type` and the catalog's
        `@wisp/agent/...` imports count. It has no baseline ([#438](https://github.com/fedeya/wisp-ai/pull/438)).
  - [x] Move-only: the MCP files to `integrations/mcp/` ([#441](https://github.com/fedeya/wisp-ai/pull/441)).
  - [x] The doors, one PR each, with every consumer (rule 8). The first
        removed `./tools`, which nothing imported ([#449](https://github.com/fedeya/wisp-ai/pull/449)); the 24 single-file
        exports then became `./tool` ([#450](https://github.com/fedeya/wisp-ai/pull/450)), `./content` ([#451](https://github.com/fedeya/wisp-ai/pull/451)), `./config` ([#452](https://github.com/fedeya/wisp-ai/pull/452)),
        `./mcp` ([#453](https://github.com/fedeya/wisp-ai/pull/453)), `./models`, built to `dist/` ([#454](https://github.com/fedeya/wisp-ai/pull/454)), `./engine` ([#455](https://github.com/fedeya/wisp-ai/pull/455))
        and `./contract/*` ([#456](https://github.com/fedeya/wisp-ai/pull/456)), which now also carry the game, memory and MCP
        storage ports. The package exports exactly those seven doors, plus
        `./package.json`.
  - [x] `Game` and `Memory` fail with `HostError` instead of `Error`, and the
        server's implementations and the eval harness map their failures. It
        got its own PR because the text the model reads for a failure can
        change; it did not ([#444](https://github.com/fedeya/wisp-ai/pull/444)).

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
      `throw`, `try` or `JSON.parse` left. `@wisp/releases` returns
      `releaseChannel`'s unsupported versions as `undefined` and takes a branded
      `NightlyVersion` in `newerNightly`, so its callers check with
      `isNightlyVersion` first ([#405](https://github.com/fedeya/wisp-ai/pull/405)); the package has no `throw` or `try` left.
- [x] One helper for the case-insensitive Windows names: `scripts/environment.ts`
      reads them through the agent's `Environment.variable` ([#562](https://github.com/fedeya/wisp-ai/pull/562)).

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
      `AtomHttpApi`, starting with a per-test `RegistryProvider` helper. Phase 4's
      `HttpApi` landed in [#414](https://github.com/fedeya/wisp-ai/pull/414), so that spike can start.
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
      which stay until the components move onto Effect (phase 4 left `api/index.ts` running the client, [#414](https://github.com/fedeya/wisp-ai/pull/414)).
- [x] **Decision (2026-11-29): React and Zustand stay, and components hand
      Effects to the store's runtime.** Zustand is the only owner of state;
      neither `@effect/atom-react` nor React Query is added. Every export of
      `@effect/atom-react` is unstable, the spike above added 19 kB gzip and
      test friction, and its `AtomHttpApi` turns transport errors into defects.
      Almost all of Wisp's server data is the one status the store polls every
      3 s, so atoms would gain little. Revisit atoms only if that status becomes
      a stream.
  - [x] `DesktopCallError` is a union of the real failures instead of a
        `Schema.Defect`: `HostCallFailed` (the native host or Tauri rejected a
        call, with the Rust host's message), the contract's
        `DesktopRequestError`, `Schema.SchemaError` and `HttpClientError`, so
        components can `catchTag`; the text players read is the same ([#509](https://github.com/fedeya/wisp-ai/pull/509)).
  - [x] The store's operations are the `DesktopSession` service on its
        runtime. `work(label, action, success?, target?)` succeeds with
        `Option<A>`, and `call`, `write`, `refresh` and the rest are Effects.
        The store's `run` (`useDesktopRun()`) forks a component's Effect into a
        `FiberSet` the session owns, so a write lives as long as the session:
        one started in a dialog still finishes and refreshes after the dialog
        unmounts, and disposing the session interrupts it. No component-lifetime
        variant was needed, because the reads made on mount went into the
        store. `ConnectionEditor`'s discover and save flow is one `Effect.gen`
        ([#516](https://github.com/fedeya/wisp-ai/pull/516)).
  - [x] `McpForm` decodes its JSON fields with `Schema.fromJsonString` and
        fails with `InvalidMcpField` instead of throwing ([#519](https://github.com/fedeya/wisp-ai/pull/519)); the other
        server-calling components hand their writes to `run`, and a
        confirmation holds an Effect ([#524](https://github.com/fedeya/wisp-ai/pull/524)).
  - [x] "Start with Windows" and usage analytics live in the store and are
        read and saved with `nativeCall` ([#529](https://github.com/fedeya/wisp-ai/pull/529)). The store clears its
        feedback with `Effect.sleep`, and the four copy-feedback timers are
        one plain React hook, `useCopyFeedback`, kept on purpose with an
        allowance ([#532](https://github.com/fedeya/wisp-ai/pull/532)).
  - [x] `callServer`, its `Effect.runPromise` and `promised` are deleted, every
        component and route is marked `// @effect-migrated`, and oxlint forbids
        importing `ManagedRuntime` and calling `Effect.run*` in
        `components/**` and `routes/**`, apart from the Updates and updater
        window stores, which own a runtime each ([#539](https://github.com/fedeya/wisp-ai/pull/539)).
  - Kept as they are on purpose: `useCopyFeedback`, `WindowTitleBar`'s
    `Promise` calls to the Tauri window (its `getCurrentWindow()` guard is a
    `Result.try`), the adapters `api/calls.ts`, `api/server.ts` and
    `api/desktop.ts`, the runtime owners `desktop-controller.ts`,
    `updates-store.ts` and `updater-store.ts`, `native-shell.ts`,
    `onboarding-telemetry.ts` and the test helpers.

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
- [x] Settings: write `config.local.json` encoded with its own schema instead of
      the saved object through `Record(String, Unknown)`; its keys then follow
      the schema's field order instead of the order they were first saved in
      ([#341](https://github.com/fedeya/wisp-ai/pull/341), done in [#503](https://github.com/fedeya/wisp-ai/pull/503)). A value it could not read back fails and is not written.
- [x] JSON settings files: accept a UTF-8 byte order mark. They are read like
      Node's `readFile(file, 'utf8')`, which keeps it, so the file fails to
      parse ([#341](https://github.com/fedeya/wisp-ai/pull/341)). The tests that pin the failure change with
      it: `search.json` in `web-search.test.ts` [#343](https://github.com/fedeya/wisp-ai/pull/343), the telemetry file in
      `usage.test.ts` [#353](https://github.com/fedeya/wisp-ai/pull/353), and `platform/json-file.test.ts` (done in [#506](https://github.com/fedeya/wisp-ai/pull/506)). `mcp.json` is read by the MCP manager with its own decoder and still keeps it.
- [x] Tool schemas: drop `effectToolInput`'s `layout: 'zod'`, now that every
      family is on `Schema`, and send the model Effect's own JSON Schema. The shim
      rewrites it as zod wrote it: zod's keyword order, `properties: {}` on every
      object without properties, and no `additionalProperties: true`. One
      deliberate snapshot update, checked against the evals. It also removes
      `Const`, `DiscriminatedUnion` and the `zodJsonSchemaKey` marker in
      `contract/tool-inputs.ts`, the `const` and `oneOf` rewrites in
      `zodLayoutObject`, and the other zod wording there (`StringRecord`,
      `KeyedRecord`, `Described`) ([#346](https://github.com/fedeya/wisp-ai/pull/346), [#352](https://github.com/fedeya/wisp-ai/pull/352), [#356](https://github.com/fedeya/wisp-ai/pull/356), [#363](https://github.com/fedeya/wisp-ai/pull/363), done in [#513](https://github.com/fedeya/wisp-ai/pull/513)).
      Tagged unions read as `anyOf` with one-value `enum`s, and a keyed record's
      values sit under `patternProperties`; the evals pass 9/9 before and after.
      `KeyedRecord` and `LimitedString` stay, since they decode differently
      from the plain schema.
- [x] Repositories (proposed in [#307](https://github.com/fedeya/wisp-ai/pull/307); the stores moved in [#384](https://github.com/fedeya/wisp-ai/pull/384)):
  - [x] The startup read of chats takes `BEGIN IMMEDIATE`; every write
        transaction already does, and the read stays deferred (done in [#518](https://github.com/fedeya/wisp-ai/pull/518)).
  - [x] Rows are validated against their schemas when read, and a damaged row
        fails with `CorruptRecord` (done in [#530](https://github.com/fedeya/wisp-ai/pull/530)). A read that
        lists rows skips a damaged one and logs `storage.corrupt_record`; a change that
        needs it fails with `CorruptRecord`, and removing it works. Memory still fails
        the whole read on a damaged row.
  - [x] The legacy JSON import (`importProductData`) runs once as a startup step
        instead of lazily in every store method (done in [#526](https://github.com/fedeya/wisp-ai/pull/526)).
  - [x] Panels are read from SQLite on every call instead of an in-memory copy
        (done in [#527](https://github.com/fedeya/wisp-ai/pull/527)).
  - [x] The routine scheduler ticks on `Schedule.fixed('3 seconds')`; it uses
        `Schedule.windowed` today, the windows `setInterval` fired in ([#383](https://github.com/fedeya/wisp-ai/pull/383), done in [#517](https://github.com/fedeya/wisp-ai/pull/517)).
  - [x] `migrations/product-json.ts` moves off `JSON.parse` and `node:crypto`
        (`Digest`), which can reject legacy files it accepts today ([#384](https://github.com/fedeya/wisp-ai/pull/384), done in [#531](https://github.com/fedeya/wisp-ai/pull/531)). It accepts the same files; one that is not JSON fails with Schema's message.
- [x] Capabilities: keep the capability state in a `SubscriptionRef`, and
      publish the agent's file and call `changed()` from one subscriber instead
      of the explicit `publish` calls and the before and after comparisons in
      the packet receiver and the health check. It changes when the addon and
      the agent hear about a change ([#360](https://github.com/fedeya/wisp-ai/pull/360), done in [#508](https://github.com/fedeya/wisp-ai/pull/508)). An availability that says
      something new is a change too; `publish` stays only where the file has to be
      current first, the agent's start and a turn's start.
- [x] Model connections: decode a provider's discovery body strictly, per
      provider, instead of reading each listed model through lenient fields,
      and keep the connection state in a `SubscriptionRef`, so the catalog
      refreshes when connections change rather than after each account
      operation ([#371](https://github.com/fedeya/wisp-ai/pull/371), done in [#534](https://github.com/fedeya/wisp-ai/pull/534)). A listed model with a field of
      the wrong type is skipped with a warning, and the ChatGPT account the models
      come from counts as a connection.
- [x] Reply previews: they live in the `WeakMap` beside the chats, so
      publishing one is a `commit` without a chat change, and every new version
      of a reply message has to carry its preview (`carryReplyPreview`). Keeping
      the preview in the session, or on the chat's view, would make every tell
      follow a stored change ([#487](https://github.com/fedeya/wisp-ai/pull/487), done in [#544](https://github.com/fedeya/wisp-ai/pull/544)). `Session.replyPreviews`
      holds them, stored with the chat by `SessionState.stageReply`.
- [x] The undo button's preview: after a settings action, "Undo changes"
      reached the reply's preview through an array the preview's shallow copy
      shared with the message. `reviseReplyMessage` adds it to the shown preview
      explicitly now; when the last preview was taken from an equal but different
      array, the button shows where it did not before ([#487](https://github.com/fedeya/wisp-ai/pull/487), done in [#547](https://github.com/fedeya/wisp-ai/pull/547)).
      A turn's previews end with the turn, so a reply changed after it shows itself
      and the button always shows.
- [x] The turn runner's default message id comes from `node:crypto`'s
      `randomUUID`; `SecureRandom.uuidV4` needs the runner's layer to provide it,
      as `server.ts` does for the packet receiver ([#487](https://github.com/fedeya/wisp-ai/pull/487), [#495](https://github.com/fedeya/wisp-ai/pull/495), done in
      [#543](https://github.com/fedeya/wisp-ai/pull/543)).
- [x] Simulation: `StringRecord` keeps an own `__proto__` key that zod dropped.
      Nothing reaches it today, because WoWSims requests have no such field
      ([#356](https://github.com/fedeya/wisp-ai/pull/356), done in [#515](https://github.com/fedeya/wisp-ai/pull/515)). It drops the key under any parse
      options, as zod did, and still decodes the value under it.
- [x] Reply presentation: a reference keyed `toString`, `valueOf` or
      `hasOwnProperty` was rejected as "already identifies something else",
      because `validatePresentation` read a plain object through its
      prototype ([#400](https://github.com/fedeya/wisp-ai/pull/400), done in [#464](https://github.com/fedeya/wisp-ai/pull/464)). It collects the staged references in a
      `Map` now, as the legacy reader does. The agent's `reference` node check had
      the same bug and tests for an own key ([#466](https://github.com/fedeya/wisp-ai/pull/466)).
- [x] Reply presentation: say what happened instead of the DOM abort wordings
      the model reads today, "The operation was aborted due to timeout" and "This
      operation was aborted" ([#400](https://github.com/fedeya/wisp-ai/pull/400), done in [#552](https://github.com/fedeya/wisp-ai/pull/552)): "The reply did not request
      this presentation within 5 seconds." and "The reply was stopped."; the
      player's interruption notice keeps its wording.
- [x] Transport: a duplicated downlink helper line in `AddOns.txt` killed the
      background fiber that reached `writeControl` (the poll loop, the control
      loop or a folder watcher). `writeControl` now fails with `MailboxError`,
      and `writeFrame` logs it once and keeps polling ([#395](https://github.com/fedeya/wisp-ai/pull/395),
      [#461](https://github.com/fedeya/wisp-ai/pull/461)).
- [x] Transport: when Wisp repairs `AddOns.txt` it left a repeated helper
      line alone and logged `transport.addons_unwritable`, because it cannot know
      which copy WoW reads or which one the player meant
      ([#461](https://github.com/fedeya/wisp-ai/pull/461), done in [#505](https://github.com/fedeya/wisp-ai/pull/505)). The owner approved the safe
      version: the rewrite drops the later copies of a downlink helper, keeps the
      first and touches no other line, and logs `transport.addons_repaired`. The
      `addons_unwritable` warning stays for a frame the lane cannot hold.
- [x] Desktop import: `storageError` picks the storage-layer error tags from a
      fixed list to show the driver's message, so a new tag would show its own
      text; decide whether Desktop should show Wisp's own text for storage
      failures ([#384](https://github.com/fedeya/wisp-ai/pull/384)). `stopPreviousServer` finds "nothing listens" by
      matching `fetch failed` on the transport error, where a typed check on
      the reason would be sturdier, and a `/stop` that times out still reads
      "The operation was aborted due to timeout" ([#379](https://github.com/fedeya/wisp-ai/pull/379), done in [#537](https://github.com/fedeya/wisp-ai/pull/537)).
      Desktop keeps the driver's message for the storage layers, now from an
      exhaustive switch; only a refused connection means "not running", and a
      `/stop` that times out says so in Wisp's words.
- [x] `apps/server/scripts/migrate-replies.ts` opens the chat repository through
      `Effect.runPromise`; move it onto `effect/cli` like the other scripts
      ([#384](https://github.com/fedeya/wisp-ai/pull/384), done in [#542](https://github.com/fedeya/wisp-ai/pull/542)).
- [x] Model errors: `normalizeModelError` rebuilds a failed model response with
      its `retry-after`, but the server's own reading of ChatGPT's error bodies
      (title completions in `models/connections.ts`, web search in
      `integrations/search/responses.ts`) redacts the message and rebuilds no
      response; check whether either caller should back off on it ([#377](https://github.com/fedeya/wisp-ai/pull/377)).
      The server's proxy could normalize failed responses itself, and
      `contract/model-errors.ts` then moves to the server, once the eval bridge
      may send the normalized body: today the AI SDK `fetch` callback in
      `models/connection-model.ts` runs `normalizeModelError`, and moving it
      changes what the eval bridge sends for a failed status ([#427](https://github.com/fedeya/wisp-ai/pull/427), done in [#549](https://github.com/fedeya/wisp-ai/pull/549)).
      The proxy answers a failed ChatGPT response as `{error: {message}}` with
      its status and `retry-after`, which now reaches the AI SDK; titles and web
      search make one attempt each, so neither backs off on it.
- [x] Typed failures for the `Game` and `Memory` ports instead of `Error`
      ([#410](https://github.com/fedeya/wisp-ai/pull/410), done in [#444](https://github.com/fedeya/wisp-ai/pull/444)). The text the model reads is unchanged, and
      `errorText` now reads a `HostError` as the error it carries.
- [x] The agent's tools reached the server through `agentRPC`'s `fetch` and
      `process.env`; they call the host's ports directly ([#410](https://github.com/fedeya/wisp-ai/pull/410), done in
      [#423](https://github.com/fedeya/wisp-ai/pull/423)).
- [x] Tool deadlines: say which call timed out. A game or memory call past its
      budget fails with a `ToolError` that reads "The game did not answer
      within 35 seconds." (60 for gear reads) or "Memory did not answer within
      35 seconds." instead of Effect's "All fibers interrupted without error"
      ([#410](https://github.com/fedeya/wisp-ai/pull/410), done in [#462](https://github.com/fedeya/wisp-ai/pull/462)); stopping the turn still interrupts the call and
      the model reads no timeout.
- [x] Host port deadlines: a call to a host port past its `hostDeadline` still
      reads "The operation was aborted due to timeout"; say which port did not
      answer, as game and memory calls do ([#423](https://github.com/fedeya/wisp-ai/pull/423), [#462](https://github.com/fedeya/wisp-ai/pull/462), done in [#551](https://github.com/fedeya/wisp-ai/pull/551)): "Web search did not
      answer within 45 seconds."
- [x] Host ports: stopping a turn lets a routine, panel or title change finish
      (`finishing`), as the old routes finished a request after the agent hung
      up; decide whether stopping the turn should interrupt it. The 32 KiB and
      1 MiB body limits came from the HTTP transport and now only cap what the
      model can send; decide whether to keep them. Each port answers
      `HostReading` (`object`), as `rpcResponses` checked it; type each result
      ([#423](https://github.com/fedeya/wisp-ai/pull/423), done in [#554](https://github.com/fedeya/wisp-ai/pull/554)). A change that started finishes and none starts
      after the stop; the limits stay; panels and routines answer
      `PanelReading` and `RoutineReading`, and the read-only ports keep
      `HostReading` until their integrations settle.
- [x] TheWoWDB in the agent: the lookups need no host authority, so they could
      move into `apps/agent` as the [package boundaries](package-boundaries.md#keep-tool-implementation-with-the-agent)
      ask. That drops the check for a live connection every lookup makes today
      ([#423](https://github.com/fedeya/wisp-ai/pull/423), done in [#541](https://github.com/fedeya/wisp-ai/pull/541)). The client lives in
      `integrations/thewowdb/` and the `Database` port is gone. The live
      connection and per-call capability checks are dropped: the catalog is
      public, and the tools are still offered only while their capability is on.
- [x] `ToolDefinition` keeps `any` defaults for `Input` and `Output`, because
      the registry mixes tools of different types. Replace them with an erased
      tool built by `defineTool`, whose labels read decoded input, so a label
      never sees the model's raw `tool_call` input; that changes when labels show
      ([#412](https://github.com/fedeya/wisp-ai/pull/412), [#419](https://github.com/fedeya/wisp-ai/pull/419)). `wisp/dungeon-loot.json` is typed by its JSON import,
      not decoded with `Schema` ([#410](https://github.com/fedeya/wisp-ai/pull/410), done in [#545](https://github.com/fedeya/wisp-ai/pull/545)). `defineTool`
      returns a `Tool` that opens its definition with `use`, and a call whose
      input does not decode shows no label; the loot catalog decodes with
      `LootData`.
- [x] Model proxy: when a provider's stream breaks after its status, the agent
      reads what the transport failed with, or the deadline's `TimeoutError`,
      where the closed loopback socket read "terminated"; a model request that
      is not JSON fails with Schema's message instead of `JSON.parse`'s; and a
      tool or model call that arrives while the turns drain now reaches the host
      until the turn is interrupted, where closing the agent server refused it
      ([#427](https://github.com/fedeya/wisp-ai/pull/427), done in [#550](https://github.com/fedeya/wisp-ai/pull/550)). The deadline reads "The AI did not finish its answer
      within 180 seconds.", a request that is not JSON "Invalid model request";
      a broken stream keeps the transport's text, and calls during shutdown still
      reach the host until their turn is interrupted.
- [x] Desktop API: three differences from Hono. A request without
      `content-type` has its body parsed as JSON, where Hono ignored it and
      decoded `{}`, and a JSON request with another `content-type` answers 415 as
      text, where Hono decoded `{}`; a chunked body over 100 kB answers 400 with
      the body reader's message instead of "Request is too large" (a body with
      `Content-Length` answers as before); and a reply that fails its own schema
      is a 500, where Hono sent it and the webview rejected it. The Rust host
      always sends `application/json` ([#414](https://github.com/fedeya/wisp-ai/pull/414), done in [#510](https://github.com/fedeya/wisp-ai/pull/510)). Decided: a body
      without `content-type` stays read as JSON and another type answers
      `400 { error }` instead of the text 415, so the host can show it; a chunked
      body over the limit answers "Request is too large" again; and an invalid
      reply stays a 500, now `{ error }` and logged as `desktop.reply_invalid`.
- [x] Snapshot publishing: `invalidate` still follows what has no change stream
      (the app update and the game's reports; the flags, health checks and
      engine readiness became publisher change streams in [#465](https://github.com/fedeya/wisp-ai/pull/465)), and
      the packet receiver's `invalidate` after a `routine_action` is redundant
      now that `RoutineRepository` announces its changes; give each a stream and
      drop the calls ([#422](https://github.com/fedeya/wisp-ai/pull/422), done in [#528](https://github.com/fedeya/wisp-ai/pull/528)). `AppUpdate` is a
      `SubscriptionRef`, `RoutineRepository.observe` announces a routine it left
      pending, and `SnapshotPublisher` keeps only `flush`.
- [x] MCP capability switch: `McpCapabilities.setCapability` starts or stops an
      MCP server before it saves the switch, undoes that when the save fails and
      fails the request when the server cannot be switched. Reacting to
      `CapabilitySettings.changes` would save first and only log a failed
      switch, so moving it onto the stream is a behavior change ([#425](https://github.com/fedeya/wisp-ai/pull/425), done in [#521](https://github.com/fedeya/wisp-ai/pull/521)).
      The servers follow every saved switch; `setCapability` saves first, then waits
      for the switch, and a server that cannot be switched fails the request with the
      switch kept saved.
- [x] The engine's `send` stream: the server's turn runner,
      `agent/agent-session.ts` and the packet receiver read a turn through
      `send`'s `AsyncIterable` and Promise and `end`'s Promise. Reading
      `AgentEngine.send`'s stream directly would drop `make`'s last
      `Effect.run*` and the runner's `allow=effectPromises`; it changes how the
      runner waits for a result, so it is its own PR in `turns/`. The evals
      harness, `engine.test.ts` and `agent-integration.test.ts` open and close
      the engine's scope with `Effect.runSync` and `runPromise`; they could move
      to `@effect/vitest` with the engine as a scoped layer ([#482](https://github.com/fedeya/wisp-ai/pull/482), done in
      [#523](https://github.com/fedeya/wisp-ai/pull/523)). A turn fails its stream with `TurnFailed`, and one
      the engine interrupted on its own settles as interrupted, not cancelled.
- [x] `ModelFailures`: a `Ref`-backed service on `Clock`; `record` and `since`
      are Effects stamped with `Clock.monotonicTimeNanos`, the turn runner takes
      its mark from the same clock, and the tests use `TestClock`. It replaces
      `LatestFailures`, which only wrapped it
      ([#479](https://github.com/fedeya/wisp-ai/pull/479), done in [#490](https://github.com/fedeya/wisp-ai/pull/490)).
- [x] Model failures: carry the failure kind in the turn's error instead of the
      `ModelFailures` side store, then delete `ModelFailures`. The proxy records
      a failure's kind per session and the turn runner reads it back with
      `since`, because the AI SDK wraps the proxy's fetch rejection and the kind
      is lost on the way. The runner can recover it from the error's `cause`
      chain. It removes `modelFailuresLayer`, the proxy's recorder and the
      runner's `modelFailures` option; the owner agreed to it on 2026-11-29
      ([#490](https://github.com/fedeya/wisp-ai/pull/490), done in [#536](https://github.com/fedeya/wisp-ai/pull/536)). `turnFailureKind` reads the
      proxy's `ModelProxyFailure`, a provider's status or a broken model call
      from `TurnFailed's` causes; a turn that failed for another reason names none.
- [x] Session log: `session-message.ts` stores a tool's `content` output as
      `Array(Unknown)`, and `session/replay.ts` checks the parts when it replays
      them ([#471](https://github.com/fedeya/wisp-ai/pull/471)). Giving the log's `ToolOutput` the part schema would
      reject a malformed row when the session loads instead; that changes which
      stored rows load (done in [#535](https://github.com/fedeya/wisp-ai/pull/535)). The parts decode when the session
      loads; a result that does not decode still loads and replays as the
      error text the model read before, so it never stops the rest of the
      session. A new result whose parts JSON cannot hold is logged as a failed
      call with that text.
- [x] Skills: `wisp/content.ts` tells a skill folder that is a file apart by the
      `ENOTDIR` code on the platform error's cause. A `Path` or `FileSystem`
      stat of each entry would say it directly, but pkg's snapshot `readdir` is
      why entries are listed by name only, so check it in the packaged engine
      first ([#472](https://github.com/fedeya/wisp-ai/pull/472), checked in [#525](https://github.com/fedeya/wisp-ai/pull/525)). The stat fails there:
      `FileSystem.stat` reads bigint stats, which pkg's snapshot does not give
      ("Cannot convert 0 to a BigInt"), so the `ENOTDIR` check stays, with a
      test of its own.
- [x] Connection models: `connectionModel` keeps five positional arguments; an
      options object would read better at its call sites. A `transformParams`
      whose signal aborts rejects with Effect's interruption, as `runPromise`
      with a `signal` did before ([#481](https://github.com/fedeya/wisp-ai/pull/481), done in [#520](https://github.com/fedeya/wisp-ai/pull/520)). It takes
      `ConnectionModelOptions`, and an aborted `transformParams` rejects with
      the signal's reason, as the model's fetch does.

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
overlap in `apps/server/src/server.ts` (a layer added to the graph) are fine: the PR that merges second merges `main` and resolves them.
Only rewrites of the composition root itself (phase 5) go one at a time. The
scoreboard test fails only when a count rises above the baseline, so PRs don't
lower the baseline; it is lowered with `pnpm --filter @wisp/tests effect:baseline`
after they merge. A PR that has to raise a count honestly (an adapter's
`Effect.run*`, a new `throw` the code needs) raises it in its own diff and says
why. The lint baseline works the same way, with one more rule: a PR that adds or
changes a ratchet records its baseline on top of every PR merged since its
branch started. [#405](https://github.com/fedeya/wisp-ai/pull/405) and [#406](https://github.com/fedeya/wisp-ai/pull/406) each passed alone and broke `main` together,
until [#409](https://github.com/fedeya/wisp-ai/pull/409) fixed it.

## Writing a migration PR

1. Read `node_modules/effect/AGENTS.md` and the matching reference in
   [`.agents/skills/effect/references/`](../.agents/skills/effect/references/).
2. Convert the module (its own schemas included) and all its consumers,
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

# Architecture

[Development](development.md) · [Package boundaries](package-boundaries.md)

How code is laid out inside the server and the agent. [Package
boundaries](package-boundaries.md) covers what each workspace owns and which
workspaces may import each other; this page covers the folders inside two of
them. Tests enforce both layouts.

## Principles

1. **Folders by domain, not by kind.** A folder is about one part of Wisp
   (chats, routines, the game connection) and owns its services, repository,
   schemas, desktop API handlers and the agent host port it implements. No
   `services/`, `utils/` or `helpers/` folders. A domain is a part of Wisp, not
   a feature: new features land in an existing domain, and a domain that grows
   gets subfolders inside it.
2. **One direction.** Folders never import each other in a cycle.
3. **Contracts stay in packages:** `@wisp/protocol` (Desktop and server,
   including the `HttpApi`), `@wisp/agent/contract` (agent and host),
   `@wisp/wow-bridge` (addon wire format), `@wisp/db` (SQLite schema).
4. **Names.** kebab-case and one main export per file. Inside a domain, name a
   file by its role or concept without repeating the domain (`routines/repo.ts`,
   `routines/scheduler.ts`, not `routines/routine-store.ts`); qualify only when
   two files in one folder share a role (`users-repo.ts`, `accounts-repo.ts`).

## Server

`apps/server/src` is the local host: an entry point, the layer graph, and one
folder per domain.

- **`platform/` for the machine and the network.** Configuration, logging, the
  HTTP client, JSON settings files and the secret vault: adapters every domain
  may use, with no domain logic.
- **`http/` for servers.** Listeners, security middleware and which API is
  served where. Handlers stay in their domain (`api.ts`) and stay thin.
- **The root holds the entry point and the layer graph only:** `main.ts`
  launches `ServerLayer`, and `server.ts` composes the domains' layers into it.
  Nothing else is added there.
- **Imports go one way:** `platform/` ← domains ← `http/` ← `server.ts`.

```text
main.ts           process entry: launches ServerLayer with NodeRuntime.runMain
server.ts         ServerLayer, the layer graph
platform/         config, http-client, json-file, logger, errors, secret-vault, loopback, lifecycle
http/             the Desktop HttpApi server and status
auth/             ChatGPT sign-in and its callback page, account operations
capabilities/     capability switches and integration availability
chat/             chats, their history, references and replies
game/             transport, packet receiver, snapshot publisher, item loading, the agent's Game port
models/           connections, catalog, failures, timing, the model proxy
routines/         the Routines service, repository, scheduler, gate
session/          SessionState on SubscriptionRef and its change stream
turns/            agent engine wiring, turn runner, turn context, agent history and sessions
integrations/     one domain per external service: everloot/, mcp/, search/, simulation/
memory/  panels/  features/  telemetry/  settings/  migrations/  evals/
```

### Doors

A domain's `index.ts` is its public surface, its door. Other domains import it
as `#/<domain>` (`#/routines`, `#/integrations/search`) and platform modules as
`#/platform/<name>`, through the `imports` field of `apps/server/package.json`:

```json
"imports": { "#/platform/*": "./src/platform/*.ts", "#/*": "./src/*/index.ts" }
```

Node, TypeScript, Vitest and esbuild resolve it as is. `index.ts` exports
explicitly (the service, its layer, and the schemas, types and errors other
domains need), never `export *`. Everything else in the folder is private:
only files inside the domain import it, with relative paths. A small domain
can be just its `index.ts`.

[`tests/domain-boundaries.test.ts`](../tests/domain-boundaries.test.ts)
enforces this for each domain with a door (an `index.ts`, or `platform/`):
other domains reach it through `#/`, never a relative path; no file outside it
imports its private files; such domains don't import each other in a cycle; and
the `src/` root holds only `main.ts` and `server.ts`.

Tests mirror the domains under `apps/server/tests/`
(`tests/routines/scheduler.test.ts`). A test may import its own domain's
private files and other domains through `#/<domain>`.

## Agent

The agent is a library: the server runs it in process, and the evals are a
second host that provides its own ports (`apps/agent/evals/runtime/harness.ts`).
It has no entry point, platform adapters or servers, so its root holds only
`engine.ts`, and its doors are the package's exports rather than `#/` imports.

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

The turn sits above the catalog: `execution/` assembles each turn's tools from
`wisp/`, which writes them with `tools/`.
[`tests/agent-layers.test.ts`](../tests/agent-layers.test.ts) enforces this
order, with no baseline. It counts every import: relative paths,
`import type`, and the package's own `@wisp/agent/...` specifiers, which the
catalog uses, resolved through the package's `exports`.

- **A port lives with the data it carries.** A port is a `Context.Service` the
  host provides. `contract/` holds each one with the schemas of what it takes
  and returns, the rules for reading them, and `HostError`, which every port
  fails with. `HistoryStore` stays in `session/`, next to the format it stores.
- **`contract/` is a leaf.** It imports only `effect`, `@wisp/protocol` and its
  own files.
- **Only the contract lives in `contract/`.** What only the server uses lives
  in the server.
- **One door per area.** The package exports `./engine`, `./contract/*`,
  `./config`, `./models` (built to `dist/` for the installed bridge), `./mcp`,
  `./tool` and `./content`. The catalog reaches the tool API only through
  `@wisp/agent/tool`, and integration tests use the same doors.

## Moving files

- A module that only needs to move gets a move-only PR, so Git shows renames
  and nothing else; it is never mixed with a rewrite.
- Moving keeps a file's package export name; replacing a module's API renames
  or removes the export and updates every consumer in the same PR, with no
  compatibility aliases.
- A file that moves into its domain drops the domain prefix from its name
  (`routines/routine-store.ts` → `routines/repo.ts`), and its importers from
  other domains switch to `#/<domain>`.

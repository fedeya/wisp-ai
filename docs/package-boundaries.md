# Package boundaries

[Development](development.md) · [Game transport](transport.md)

**A change should stay with the part of Wisp it belongs to.** Changing a SQLite
table shouldn't affect a client. Changing the addon mailbox shouldn't affect
agent tools. Testing a tool shouldn't require a running host.

This guide describes the target architecture. [Where to start](#where-to-start)
calls out where the code still differs from it.

## The local runtime

```text
Desktop ───► Desktop API contract ◄─── Server
                                         ├──► Agent
                                         ├──► WoW bridge
                                         └──► SQLite storage
```

Arrows show source dependencies. The addon exchanges messages with the WoW bridge;
it doesn't import the bridge's TypeScript. Packaging the server with desktop is
a build dependency, separate from what the desktop UI imports.

| Workspace             | Responsibility                                                                                                                                                              |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server`         | Runs the local host. Owns application workflows and permissions, and wires the agent, game transport, and storage together.                                                 |
| `apps/agent`          | Owns the harness that runs model turns, the tools and their implementations, and how context is assembled. Declares the capabilities it needs from the host.                |
| `apps/desktop`        | Owns the desktop UI and supervises the local process. The UI uses the Desktop API to reach the host.                                                                        |
| `addon/WispAI`        | Owns the in-game UI, WoW API calls, and the Lua side of the game transport.                                                                                                 |
| `packages/wow-bridge` | Owns the TypeScript side of the game transport: mailbox framing, delivery, and matching responses to requests. The server decides what an event means for the application.  |
| `packages/db`         | Owns the SQLite file format, schema migrations, and connection lifecycle. Tables and transaction types stay out of client and agent APIs.                                   |
| `packages/protocol`   | Holds the Desktop API contract and product values shared across components. Agent-only requests, mailbox framing, and persisted rows belong to their respective boundaries. |

## Build, release, and test

| Workspace            | Responsibility                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `apps/web`           | Presents setup and release information. Builds independently of the local runtime.                                      |
| `packages/releases`  | Provides shared version and channel rules to desktop, web, and release tooling.                                         |
| `packages/game-data` | Generates versioned game data. Runtime code consumes the generated data.                                                |
| `scripts`            | Builds, stages, and publishes artifacts. Can compose workspaces without making production code depend on build scripts. |
| `tests`              | Checks behavior across workspaces through their exports. Production code has no dependency on the test harness.         |

## Where to start

### Separate contracts by who uses them

[`desktop-api.ts`](../packages/protocol/src/desktop-api.ts) already lets
desktop and server share a contract without importing each other. Keep that
separation when reorganizing `@wisp/protocol`. A routine definition can be a
shared product value; a mailbox slot count belongs to the game wire format.
Move wire constants and encoders with the bridge, and expose packaging helpers
through an entry point for their actual consumers.

### Keep tool implementation with the agent

A tool owns how it answers its question: which data to read, which sources to
combine, and what to return to the model. It can read bundled game data or call
an external API directly, using an agent-owned client when that makes the
integration easier to reuse or test. A network call alone doesn't make an
operation the server's job.

Ask the host for operations that need its authority or resources: access to the
active WoW session, mutations to shared player state, or access mediated by
host-managed credentials. The host checks session ownership and permissions and
provides the operation the tool needs. The tool decides how to use the result.

The agent asks through ports, services its host provides:
[`Game.Service`](../apps/agent/src/contract/game.ts) for live game access, and
the [tool ports](../apps/agent/src/contract/tool-ports.ts) in `contract/` for
panels, routines, simulations, web search, presentations and titles. The server implements them in process, and an eval supplies its
own. Before adding a port, check whether the work belongs in the agent in the
first place.

- [`wow__dungeon_loot`](../apps/agent/src/wisp/tools/wow__dungeon_loot.ts)
  already does this: the agent selects drops from its bundled AtlasLoot data
  and builds the answer, asking `Game.Service` for the live item and equipment
  reading.
- [TheWoWDB](../apps/agent/src/integrations/thewowdb/thewowdb.ts) lookups run in
  the agent: the catalog is public, so they need no session or host credential.
- [`wow__item_sources`](../apps/agent/src/wisp/tools/wow__item_sources.ts) is a
  candidate for the same split. Today the server
  [combines Everloot relations with in-game names and prices](../apps/server/src/integrations/everloot/item-sources.ts).
  The agent can own that composition while the host continues to enforce
  access to the active game session and the enabled integrations.

### Give each application operation one owner

The [agent's memory port](../apps/server/src/memory/agent-access.ts) and
[addon handler](../apps/server/src/game/packet-receiver.ts) can resolve identity
and permissions differently. Both should delegate memory edits to the same
host operation. That operation owns whose memory changes, the quota, and the
resulting order. SQLite is how it persists the result.

## When to draw another package boundary

Start with a module and a clear API. Split a workspace when consumers need
different dependency surfaces, or when a component needs to build or run on
its own. A second client could justify a shared client SDK; a second host
could justify extracting application workflows. Memory, chat, and routines
can share workflows inside the current host.

## What CI can check

The [current package-boundary test](../tests/package-boundaries.test.ts)
checks whether the imports it scans are declared. To enforce the target,
check source imports separately from the build graph:

- Desktop frontend code can import the Desktop API contract; it can't import
  the server implementation.
- The agent can import shared product values; it can't import the host,
  SQLite storage, or the game transport.
- Contract packages can't import the components that implement them.

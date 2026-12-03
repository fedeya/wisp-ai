import { assert, test, expect, vi } from 'vitest';
import {
  ConfigProvider,
  Context,
  Effect,
  Exit,
  Layer,
  Redacted,
  Result,
  Schema,
  Scope,
} from 'effect';
import { FetchHttpClient } from 'effect/http';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import * as NodeServices from '@effect/platform-node/NodeServices';
import { layerWith, type ServerOptions } from '../src/server.ts';
import { withChats } from './storage-fixture.ts';
import { SecretVault } from '#/platform/secret-vault';
import { Lifecycle, layer as lifecycleLayer } from '#/platform/lifecycle';
import { serverLogging } from '#/platform/logger';
import { GamePackets } from '#/game';
import { SessionState } from '#/session';
import type { Chat } from '#/session';
import { gameEvent } from './game-event-fixture.ts';
import { UPLINK_KIND, encodeMessage, replaceUplink } from '@wisp/wow-bridge/mailbox';
import { modelSchema, statusSchema } from '@wisp/protocol/desktop';
import { newChat } from '#/chat';
import { ModelHost } from '@wisp/agent/contract/agent-rpc';
import * as AgentWebSearch from '@wisp/agent/contract/web-search';
import { wowheadQuery } from '@wisp/protocol/search';

const decodeStatus = Schema.decodeUnknownSync(statusSchema);
const decodeQuery = Schema.decodeUnknownSync(wowheadQuery);
const decodeIdentity = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ port: Schema.Number, token: Schema.String, pid: Schema.Number }),
  ),
);
const decodeConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ wow: Schema.String })),
);
const decodeJsonObject = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodeSavedConnection = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const decodeModels = Schema.decodeUnknownSync(Schema.Struct({ models: Schema.Array(modelSchema) }));

/** The port, token and pid the server wrote for the desktop. */
async function readIdentity(dataDirectory: string) {
  return decodeIdentity(await readFile(path.join(dataDirectory, 'runtime/desktop.json'), 'utf8'));
}

async function fixture(configured = true, env: Record<string, string> = {}) {
  const dataDirectory = await mkdtemp(path.join(tmpdir(), 'wisp-runtime-'));
  if (configured) {
    await writeFile(
      path.join(dataDirectory, 'config.local.json'),
      JSON.stringify({ wow: path.join(dataDirectory, 'wow') }),
    );
  }
  return {
    dataDirectory,
    config: ConfigProvider.fromEnv({ env: { ...env, WISP_DATA_DIR: dataDirectory } }),
    options: { desktopPort: 0 } satisfies ServerOptions,
    secrets: new Map<string, string>(),
  };
}

/**
 * Builds the whole server in a scope of its own, on a vault that keeps
 * secrets in `f.secrets`; `stop` closes that scope, as `main.ts` does on a stop.
 */
async function start(f: Awaited<ReturnType<typeof fixture>>, options: ServerOptions = f.options) {
  const vault = Layer.succeed(
    SecretVault,
    SecretVault.of({
      read: (key) => Effect.succeed(Redacted.make(f.secrets.get(key) || '')),
      write: (key, value) =>
        Effect.sync(() => {
          f.secrets.set(key, Redacted.value(value));
        }),
    }),
  );
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(
      // ChatGPTAuth and the other services use the fake vault.
      layerWith(options).pipe(
        Layer.provide(vault),
        Layer.provideMerge(lifecycleLayer),
        Layer.provide(serverLogging),
      ),
      scope,
    ).pipe(
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
      Effect.provideService(ConfigProvider.ConfigProvider, f.config),
      // The HttpClient reads `fetch` once; this one follows `vi.stubGlobal`.
      Effect.provideService(FetchHttpClient.Fetch, (input, init) => globalThis.fetch(input, init)),
    ),
  );
  let stopping: Promise<void> | undefined;
  return {
    session: Context.get(context, SessionState),
    lifecycle: Context.get(context, Lifecycle),
    /** The ports the server gives the in-process agent's tools. */
    agentPorts: context,
    receive: (packet: Parameters<GamePackets['Service']['receive']>[0]) =>
      Effect.runPromise(Context.get(context, GamePackets).receive(packet)),
    stop: () => (stopping ??= Effect.runPromise(Scope.close(scope, Exit.void))),
  };
}

test('addon maintenance switches WoW folders without stopping the agent or the desktop API', async () => {
  const f = await fixture(false, { WISP_DEFER_WOW_TRANSPORT: '1' });
  let server: Awaited<ReturnType<typeof start>> | undefined;
  async function game(name: string) {
    const folder = path.join(f.dataDirectory, name);
    const addon = path.join(folder, 'Interface/AddOns/WispAI');
    const file = path.join(folder, 'WTF/Account/account/realm/character/AddOns.txt');
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(addon, { recursive: true });
    await writeFile(file, '');
    await writeFile(path.join(addon, 'WispAI.toc'), '## Title: Wisp');
    return {
      folder,
      async hello(session: string, seq: number) {
        const packet = { type: 'hello', session, seq, at: seq, transportVersion: 2 };
        const [frame] = Result.getOrThrow(
          encodeMessage(Buffer.from(JSON.stringify(packet)), UPLINK_KIND, 1, seq),
        );
        await writeFile(
          file,
          Result.getOrThrow(replaceUplink(await readFile(file, 'utf8'), frame)),
        );
      },
    };
  }
  try {
    const first = await game('first');
    const second = await game('second');
    const config = path.join(f.dataDirectory, 'config.local.json');
    await writeFile(config, JSON.stringify({ wow: first.folder }));
    const started = await start(f);
    server = started;
    const state = () => Effect.runSync(started.session.get);
    const { port, token } = await readIdentity(f.dataDirectory);
    async function request(route: string, body?: unknown) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data: unknown = await response.json();
      return { status: response.status, data };
    }
    const transport = (action: 'pause' | 'resume', wow?: string) =>
      request('/addon/transport', { action, wow });

    await first.hello('cached', 1);
    expect(state().activeTransport).toBe('');
    expect((await request('/status')).status).toBe(200);

    // The upgrade path resumes the configured folder once the addon is ready.
    expect((await transport('resume')).status).toBe(200);
    expect(state().activeTransport).toBe('');
    await first.hello('first', 2);
    await vi.waitFor(() => expect(state().activeTransport).toBe('first'), { timeout: 3000 });

    expect((await transport('pause')).status).toBe(200);
    expect(state().activeTransport).toBe('');
    const saved = await request('/connections/save', {
      provider: 'compatible',
      name: 'Local model',
      baseURL: 'http://localhost:1234/v1',
      models: [{ id: 'local-test', contextWindow: 64000 }],
    });
    expect(saved.status).toBe(200);
    expect(await transport('resume', path.join(f.dataDirectory, 'missing'))).toEqual({
      status: 400,
      data: { error: 'The Wisp addon is missing from the selected WoW folder.' },
    });
    expect(decodeConfig(await readFile(config, 'utf8')).wow).toBe(first.folder);

    // Failed installs can restore the previous folder. Successful installs switch it.
    expect((await transport('resume')).status).toBe(200);
    expect((await transport('resume', second.folder)).status).toBe(200);
    await first.hello('old-folder', 3);
    await second.hello('second', 4);
    await vi.waitFor(() => expect(state().activeTransport).toBe('second'), { timeout: 3000 });
    expect(decodeConfig(await readFile(config, 'utf8')).wow).toBe(second.folder);
    expect((await request('/status')).status).toBe(200);
    expect(decodeStatus((await request('/status')).data).ready).toBe(true);
  } finally {
    await server?.stop();
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

test('a fresh addon installation starts before a default model is selected', async () => {
  const f = await fixture();
  const config = { wow: path.join(f.dataDirectory, 'wow'), model: '' };
  await writeFile(path.join(f.dataDirectory, 'config.local.json'), JSON.stringify(config));
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f);
    const identity = await readIdentity(f.dataDirectory);
    const response = await fetch(`http://127.0.0.1:${identity.port}/status`, {
      headers: { authorization: 'Bearer ' + identity.token },
    });
    expect(response.ok).toBe(true);
    expect(decodeStatus(await response.json())).toMatchObject({
      auth: { status: 'signed_out' },
      gameConnected: false,
      modelConnected: false,
    });
  } finally {
    await server?.stop();
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

test('an API chat searches Wowhead through Exa without a ChatGPT account', async () => {
  const f = await fixture();
  const actualFetch = globalThis.fetch;
  const exaRequests: Record<string, unknown>[] = [];
  const exa = vi.fn(async () =>
    Response.json({
      results: [
        {
          url: 'https://www.wowhead.com/forever/spell=122/frost-nova',
          text: 'Forever reference excerpt',
        },
      ],
    }),
  );
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === 'https://api.exa.ai/search') {
      exaRequests.push(decodeJsonObject(String(init?.body)));
      return exa();
    }
    if (String(input).startsWith('https://mcp.exa.ai/')) {
      const response = await exa();
      return Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: JSON.stringify(await response.json()) }] },
      });
    }
    return actualFetch(input, init);
  });
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f);
    const identity = await readIdentity(f.dataDirectory);
    const desktop = async (route: string, body?: unknown) => {
      const r = await actualFetch(`http://127.0.0.1:${identity.port}${route}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + identity.token, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(r.ok).toBe(true);
      const data: unknown = await r.json();
      return data;
    };
    const { id } = decodeSavedConnection(
      await desktop('/connections/save', {
        provider: 'compatible',
        name: 'Local',
        baseURL: 'http://localhost:1234/v1',
        models: [{ id: 'local', contextWindow: 64000 }],
      }),
    );
    server.receive(gameEvent({ type: 'hello', session: 'live', seq: 1, at: 1 }));
    const chat: Chat = {
      ...newChat('search-chat', 'live'),
      agentSession: 'eve-search',
      status: 'working',
      modelSettings: { model: `connection:${id}:local`, effort: 'provider-default' },
    };
    const { session } = server;
    Effect.runSync(session.update((state) => ({ ...state, chats: [...state.chats, chat] })));
    /** The chat's turn settles or starts again, as the turn runner leaves it. */
    const setStatus = (status: Chat['status']) =>
      Effect.runSync(session.stageChat(chat.id, (chat) => ({ ...chat, status })));
    // The agent's web search tool, as the in-process agent calls it.
    const { agentPorts } = server;
    // The model the in-process agent reads for the chat's session.
    const selected = () =>
      Effect.runPromise(
        Effect.flatMap(ModelHost, (host) => host.selected('eve-search')).pipe(
          Effect.provideContext(agentPorts),
        ),
      );
    const search = (input: unknown) =>
      Effect.runPromise(
        Effect.flatMap(AgentWebSearch.Service, (web) =>
          web.search('eve-search', decodeQuery(input)),
        ).pipe(Effect.provideContext(agentPorts)),
      );
    expect((await selected()).webSearchAvailable).toBe(true);
    expect(await search({ query: 'Frost Nova' })).toMatchObject({
      status: 'available',
      provider: 'Exa',
    });
    setStatus('done');
    await desktop('/search/save', { provider: 'auto', apiKey: 'private-exa-key' });
    setStatus('working');
    expect((await selected()).webSearchAvailable).toBe(true);
    const result = await search({
      query: 'Frost Nova',
      depth: 'deep',
      maxResults: 7,
      maxQueries: 1,
      timeoutSeconds: 120,
      excerptCharacters: 6000,
    });
    expect(result).toMatchObject({
      status: 'available',
      provider: 'Exa',
      budget: {
        depth: 'deep',
        maxResults: 7,
        maxQueries: 1,
        timeoutSeconds: 120,
        excerptCharacters: 6000,
      },
      sources: [{ excerpt: 'Forever reference excerpt' }],
    });
    expect(exaRequests.at(-1)).toMatchObject({
      numResults: 7,
      contents: { text: { maxCharacters: 6000 } },
    });
    expect(exa).toHaveBeenCalledTimes(2);
    setStatus('done');
    const status = decodeStatus(await desktop('/status'));
    expect(status.auth.status).toBe('signed_out');
    expect(status.search).toEqual({ provider: 'auto', hasExaKey: true });
    expect(JSON.stringify(status)).not.toContain('private-exa-key');
    expect(await readFile(path.join(f.dataDirectory, 'runtime/search.json'), 'utf8')).not.toContain(
      'private-exa-key',
    );
    await desktop('/search/remove-exa', {});
    setStatus('working');
    expect((await selected()).webSearchAvailable).toBe(true);
  } finally {
    await server?.stop();
    vi.unstubAllGlobals();
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

test('the assembled runtime serves validated status, receives packets, persists and stops its process', async () => {
  const f = await fixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f);
    const identity = await readIdentity(f.dataDirectory);
    const response = await fetch(`http://127.0.0.1:${identity.port}/status`, {
      headers: { authorization: 'Bearer ' + identity.token },
    });
    expect(decodeStatus(await response.json()).auth.status).toBe('signed_out');
    server.receive(gameEvent({ type: 'hello', session: 'test', seq: 1, at: 1 }));
    server.receive(gameEvent({ type: 'new', session: 'test', chat: 'chat', seq: 2, at: 2 }));
    Effect.runSync(
      server.session.stageChat('chat', (chat) => ({
        ...chat,
        messages: [...chat.messages, { role: 'user', text: 'Hello' }],
      })),
    );
    server.receive(gameEvent({ type: 'new', session: 'test', chat: 'draft', seq: 3, at: 3 }));
    await server.stop();
    const saved = await Effect.runPromise(
      withChats(path.join(f.dataDirectory, 'runtime/wisp.sqlite'), (store) => store.load).pipe(
        Effect.provide(NodeServices.layer),
      ),
    );
    expect(saved.map((chat: { id: string }) => chat.id)).toContain('chat');
    expect(saved.find((chat: { id: string }) => chat.id === 'chat')?.messages).toEqual([
      { role: 'user', text: 'Hello' },
    ]);
    expect(saved.map((chat: { id: string }) => chat.id)).not.toContain('draft');
    await server.stop();
  } finally {
    await server?.stop();
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

test('the desktop stop opens stopping and asks main to stop once its response has left', async () => {
  const f = await fixture();
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f);
    const identity = await readIdentity(f.dataDirectory);
    expect(identity.pid).toBe(process.pid);
    expect(await readFile(path.join(f.dataDirectory, 'runtime/bridge.pid'), 'utf8')).toBe(
      String(process.pid),
    );
    const response = await fetch(`http://127.0.0.1:${identity.port}/stop`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + identity.token },
    });
    expect(response.status).toBe(200);
    expect(server.lifecycle.stopping.isOpen()).toBe(true);
    await Effect.runPromise(server.lifecycle.stopRequested.pipe(Effect.timeout('5 seconds')));
  } finally {
    await server?.stop();
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

test('an occupied desktop port falls back to a free one the desktop can reach', async () => {
  const f = await fixture();
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const address = occupied.address();
  assert(
    address !== null && typeof address !== 'string',
    'The occupied server listens on a TCP port.',
  );
  const { port } = address;
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f, { ...f.options, desktopPort: port });
    const desktop = await readIdentity(f.dataDirectory);
    expect(desktop.port).not.toBe(port);
    const missing = await Effect.runPromise(
      Effect.flip(Effect.flatMap(ModelHost, (host) => host.selected('missing'))).pipe(
        Effect.provideContext(server.agentPorts),
      ),
    );
    expect(missing.cause).toEqual(Error('No model selected for this turn.'));

    const desktopResponse = await fetch('http://127.0.0.1:' + desktop.port + '/status', {
      headers: { authorization: 'Bearer ' + desktop.token },
    });
    expect(desktopResponse.status).toBe(200);
    expect(
      Exit.isSuccess(Schema.decodeUnknownExit(statusSchema)(await desktopResponse.json())),
    ).toBe(true);
  } finally {
    await server?.stop();
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

test('a late startup failure closes the agent and already-started runtime resources', async () => {
  const f = await fixture();
  try {
    await expect(start(f, { ...f.options, desktopPort: -1 })).rejects.toMatchObject({
      code: 'ERR_SOCKET_BAD_PORT',
    });
  } finally {
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

test('desktop API saves a provider and model without WoW', async () => {
  const f = await fixture(false);
  let server: Awaited<ReturnType<typeof start>> | undefined;
  try {
    server = await start(f);
    const identity = await readIdentity(f.dataDirectory);
    async function request(route: string, body?: unknown) {
      const response = await fetch(`http://127.0.0.1:${identity.port}${route}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + identity.token, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(response.ok).toBe(true);
      const data: unknown = await response.json();
      return data;
    }
    const { id } = decodeSavedConnection(
      await request('/connections/save', {
        provider: 'compatible',
        name: 'Local model',
        baseURL: 'http://localhost:1234/v1',
        models: [
          { id: 'local-test', contextWindow: 64000 },
          { id: 'local-other', contextWindow: 32000 },
        ],
      }),
    );
    const { models } = decodeModels(await request('/auth/models'));
    const [defaultModel, otherModel] = models;
    expect(defaultModel).toBeDefined();
    expect(otherModel).toBeDefined();
    expect(models).toMatchObject([
      { slug: `connection:${id}:local-test`, efforts: [] },
      { slug: `connection:${id}:local-other`, efforts: [] },
    ]);
    // Without a saved model the default is the first; the saved one wins as soon as it is saved.
    expect(decodeStatus(await request('/status')).model).toBe(defaultModel?.slug);
    // A flag override and the model are saved to the same config.local.json.
    await request('/features/set', { id: 'ask_wisp_moments', enabled: false });
    await request('/auth/model', { model: otherModel?.slug });
    const status = decodeStatus(await request('/status'));
    expect(status.model).toBe(otherModel?.slug);
    expect(status).toMatchObject({ ready: true, gameConnected: false, modelConnected: true });
    expect(status.auth.status).toBe('signed_out');
    expect(status.features.flags).toContainEqual(
      expect.objectContaining({ id: 'ask_wisp_moments', enabled: false, override: false }),
    );
    expect(
      decodeJsonObject(await readFile(path.join(f.dataDirectory, 'config.local.json'), 'utf8')),
    ).toEqual({
      features: { ask_wisp_moments: false },
      model: otherModel?.slug,
    });
    expect(status.connections[0]?.models[0]?.contextWindow).toBe(64000);
    await request('/connections/remove', { id });
    expect(decodeStatus(await request('/status')).modelConnected).toBe(false);
  } finally {
    await server?.stop();
    await rm(f.dataDirectory, { recursive: true, force: true });
  }
});

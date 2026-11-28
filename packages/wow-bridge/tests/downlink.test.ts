import { expect, test } from 'vitest';
import { Result, Schema } from 'effect';
import { randomBytes } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import {
  MAX_PATCH_OPERATIONS,
  applyDownlink,
  parseDownlinkAck,
  prepareDownlink,
} from '../src/wire/downlink.ts';
import { parseEnvelope } from './mailbox-fixture.ts';
import type { DownlinkError } from '../src/wire/downlink.ts';
import { MAX_DECODED_BYTES, MAX_ENCODED_BYTES } from '../src/wire/mailbox.ts';

const inflated = (prepared: { body: Buffer }) =>
  inflateSync(prepared.body, { maxOutputLength: MAX_DECODED_BYTES }).toString('utf8');
const parseJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const unpack = (prepared: { body: Buffer }) => parseJson(inflated(prepared));
/** The typed fields of the envelope, for assertions on its patch. */
const fieldsOf = (prepared: { body: Buffer }) => parseEnvelope(inflated(prepared));

/** The message a downlink operation failed with, or undefined when it succeeded. */
const failure = (result: Result.Result<unknown, DownlinkError>) =>
  Result.isFailure(result) ? result.failure.message : undefined;

test('full state is compressed, bounded and reconstructs Unicode application data', () => {
  const snapshot = {
    rev: 7,
    chats: [{ id: 'a', messages: [{ text: '¡Está vivo! 🧙‍♂️ 日本語' }] }],
    requests: [],
  };
  const prepared = Result.getOrThrow(prepareDownlink(snapshot));
  expect(prepared.full).toBe(true);
  expect(prepared.revision).toBe(7);
  expect(prepared.body.length).toBeLessThan(MAX_ENCODED_BYTES);
  expect(unpack(prepared)).toEqual({ r: 7, s: snapshot });
  expect(Result.getOrThrow(applyDownlink(unpack(prepared)))).toEqual(snapshot);
  expect(Result.getOrThrow(applyDownlink(unpack(prepared)))).not.toBe(snapshot);
});

test('incremental chat updates avoid retransmitting acknowledged history and reproduce latest state', () => {
  const base = {
    rev: 20,
    chats: Array.from({ length: 30 }, (_, index) => ({
      id: String(index),
      title: 'Conversation ' + index,
      messages: [{ id: 'm', text: 'Saved history ' + index + '.'.repeat(100) }],
      status: 'idle',
    })),
    connected: true,
  };
  const next = structuredClone(base);
  next.rev = 21;
  const chat = next.chats[29];
  const message = chat?.messages[0];
  if (!chat || !message) {
    throw Error('Expected the last chat to have a message');
  }
  message.text += ' Respuesta nueva ❄';
  chat.status = 'working';
  const prepared = Result.getOrThrow(prepareDownlink(next, base));
  expect(prepared.full).toBe(false);
  const envelope = unpack(prepared);
  const fields = fieldsOf(prepared);
  expect(fields.b).toBe(20);
  expect(fields.p).toContainEqual(['s', ['chats', 29, 'status'], 'working']);
  expect(fields.p).toContainEqual([
    'a',
    ['chats', 29, 'messages', 0, 'text'],
    ' Respuesta nueva ❄',
  ]);
  expect(Result.getOrThrow(applyDownlink(envelope, base))).toEqual(next);
  expect(base.rev).toBe(20);
  expect(base.chats[29]?.status).toBe('idle');
  expect(failure(applyDownlink(envelope, { ...base, rev: 19 }))).toBe(
    'Downlink patch requires a different base revision',
  );
  expect(failure(applyDownlink(envelope))).toBe('Downlink state exceeds decoded limit');
});

test('patch application handles append, replace, object deletion and array truncation atomically', () => {
  const base = { rev: 1, list: [{ id: 'a' }, { id: 'b' }], metadata: { stale: true }, unused: 5 };
  const envelope = {
    r: 2,
    b: 1,
    p: [
      ['s', ['rev'], 2],
      ['s', ['list', 2], { id: 'c', text: 'hola' }],
      ['s', ['list', 0, 'id'], 'changed'],
      ['d', ['metadata', 'stale']],
      ['d', ['unused']],
      ['l', ['list'], 1],
    ],
  };
  expect(Result.getOrThrow(applyDownlink(envelope, base))).toEqual({
    rev: 2,
    list: [{ id: 'changed' }],
    metadata: {},
  });
  expect(base).toEqual({
    rev: 1,
    list: [{ id: 'a' }, { id: 'b' }],
    metadata: { stale: true },
    unused: 5,
  });
  const broken = { ...envelope, p: [...envelope.p, ['s', ['missing', 'child'], 1]] };
  expect(failure(applyDownlink(broken, base))).toBe('Downlink path does not exist');
  expect(base.rev).toBe(1);
  expect(base.metadata.stale).toBe(true);
});

test('malformed, sparse, dangerous and misbased patches cannot change state', () => {
  const base = { rev: 1, items: [1, 2], object: { a: 1 } };
  const malformed: [unknown, string][] = [
    [['s', ['__proto__', 'polluted'], true], 'Invalid downlink path'],
    [['s', ['constructor'], true], 'Invalid downlink path'],
    [['s', ['object', 'prototype'], true], 'Invalid downlink path'],
    [['s', ['items', 4], true], 'Invalid downlink array assignment'],
    [['s', ['items', -1], true], 'Invalid downlink path'],
    [['s', ['items', '0'], true], 'Invalid downlink array assignment'],
    [['d', ['items', 0]], 'Invalid downlink array assignment'],
    [['d', []], 'Cannot delete downlink root'],
    [['d', ['unknown']], 'Cannot delete missing downlink field'],
    [['l', ['items'], 3], 'Invalid downlink array truncation'],
    [['l', ['items'], -1], 'Invalid downlink array truncation'],
    [['l', ['object'], 0], 'Invalid downlink array truncation'],
    [['s', ['object', 'a']], 'Invalid downlink operation arguments'],
    [['d', ['object', 'a'], null], 'Invalid downlink operation arguments'],
    [['x', ['object', 'a'], 2], 'Invalid downlink operation'],
    [['s', Array(33).fill('a'), 1], 'Invalid downlink path'],
    [['s', ['object', 'b'], Array(2)], 'Sparse downlink arrays are invalid'],
    [['s', ['missing', 'b'], Number.NaN], 'Downlink state must be JSON data'],
    [['a', [], 'x'], 'Cannot delete downlink root'],
    [['a', ['items', 0], 'x'], 'Invalid downlink string append'],
    [['a', ['object', 'missing'], 'x'], 'Downlink path does not exist'],
    [['a', ['object', 'a'], 1], 'Invalid downlink string append'],
  ];
  for (const [operation, message] of malformed) {
    expect(failure(applyDownlink({ r: 2, b: 1, p: [['s', ['rev'], 2], operation] }, base))).toBe(
      message,
    );
  }
  expect(base).toEqual({ rev: 1, items: [1, 2], object: { a: 1 } });
  expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  expect(failure(applyDownlink({ r: 2, b: 1, p: [] }, base))).toBe(
    'Downlink revision does not match completed state',
  );
  expect(failure(applyDownlink({ r: 1, b: 1, p: [] }, base))).toBe(
    'Invalid downlink patch envelope',
  );
  expect(failure(applyDownlink({ r: 1, s: { rev: 2 } }))).toBe(
    'Downlink revision does not match completed state',
  );
  expect(failure(applyDownlink({ r: 1, s: base, b: 1, p: [] }))).toBe(
    'Invalid complete downlink envelope',
  );
  expect(
    failure(applyDownlink({ r: 2, b: 1, p: Array(MAX_PATCH_OPERATIONS + 1).fill([]) }, base)),
  ).toBe('Invalid downlink patch envelope');
  expect(failure(applyDownlink({ r: 0, s: base }))).toBe('Invalid downlink envelope');
});

test('string append sends only new streaming text and handles Unicode without character slicing', () => {
  const history = randomBytes(5000).toString('base64');
  const base = { rev: 100, text: history, array: ['¿Cómo va?'] };
  const next = { rev: 101, text: history + ' 🧙 ¡Bien!', array: ['¿Cómo va? 日本語'] };
  const prepared = Result.getOrThrow(prepareDownlink(next, base));
  expect(prepared.full).toBe(false);
  const envelope = unpack(prepared);
  expect(fieldsOf(prepared).p).toEqual([
    ['s', ['rev'], 101],
    ['a', ['text'], ' 🧙 ¡Bien!'],
    ['a', ['array', 0], ' 日本語'],
  ]);
  expect(prepared.body.length).toBeLessThan(150);
  expect(Result.getOrThrow(applyDownlink(envelope, base))).toEqual(next);
});

test('overly complex patches fall back to bounded complete state', () => {
  const oldFields = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['old' + i, i]));
  const newFields = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['new' + i, i]));
  const base = { rev: 1, data: oldFields };
  const next = { rev: 2, data: newFields };
  const prepared = Result.getOrThrow(prepareDownlink(next, base));
  expect(prepared.full).toBe(true);
  expect(Result.getOrThrow(applyDownlink(unpack(prepared), base))).toEqual(next);
});

test('generated deletion and append deltas round trip realistic snapshot edits', () => {
  const base = {
    rev: 50,
    chats: Array.from({ length: 80 }, (_, index) => ({
      id: String(index),
      text: 'Old message ' + index,
      old: true,
    })),
    cache: { a: 1, b: 2 },
    retired: 'field',
  };
  const shorter = {
    rev: 51,
    chats: base.chats.slice(0, 79).map(({ id, text }) => ({ id, text })),
    cache: { a: 1 },
  };
  const appended = {
    ...shorter,
    rev: 52,
    chats: [...shorter.chats, { id: 'new', text: 'Appended' }],
  };
  for (const [before, after] of [
    [base, shorter],
    [shorter, appended],
  ]) {
    const prepared = Result.getOrThrow(prepareDownlink(after, before));
    expect(Result.getOrThrow(applyDownlink(unpack(prepared), before))).toEqual(after);
  }
});

test('producer selects complete state when smaller and enforces both transport size limits', () => {
  const prepared = Result.getOrThrow(
    prepareDownlink({ rev: 2, value: true }, { rev: 1, value: false }),
  );
  expect(prepared.full).toBe(true);
  expect(failure(prepareDownlink({ rev: 1, text: 'x'.repeat(MAX_DECODED_BYTES) }))).toBe(
    'Downlink state exceeds decoded limit',
  );
  expect(
    failure(
      prepareDownlink({ rev: 1, text: randomBytes(MAX_ENCODED_BYTES + 1024).toString('base64') }),
    ),
  ).toBe('Downlink message exceeds transport limits');
  let nested: unknown = 1;
  for (let index = 0; index < 34; index++) {
    nested = { child: nested };
  }
  expect(failure(prepareDownlink({ rev: 1, nested }))).toBe('Downlink state is nested too deeply');
  expect(failure(prepareDownlink({ rev: 0 }))).toBe('Downlink state needs a positive revision');
  expect(failure(prepareDownlink({ rev: 1, constructor: 1 }))).toBe('Unsafe downlink state key');
  const cycle: { rev: number; self?: unknown } = { rev: 1 };
  cycle.self = cycle;
  expect(failure(prepareDownlink(cycle))).toMatch(/circular/i);
});

test('transport ACK validation is strict and independent from application dispatch', () => {
  expect(parseDownlinkAck({ a: [0xffffffff, 65535, 0], b: false, n: true })).toEqual({
    a: [0xffffffff, 65535, 0],
    b: false,
    n: true,
  });
  expect(parseDownlinkAck({ a: [1, 0, Number.MAX_SAFE_INTEGER], b: true })).not.toBeNull();
  const invalid = [
    null,
    [],
    {},
    { a: [1, 2, 3] },
    { a: [0, 1, 2], b: true },
    { a: [0x100000000, 1, 2], b: true },
    { a: [1, 65536, 2], b: true },
    { a: [1, 0, -1], b: true },
    { a: [1.5, 0, 1], b: true },
    { a: [1, 0.5, 1], b: true },
    { a: [1, 0, 1.5], b: true },
    { a: [1, 0, Number.MAX_SAFE_INTEGER + 1], b: true },
    { a: [1, 0, 1], b: 'true' },
    { a: [1, 0, 1, 2], b: true },
    { a: [1, 0, 1], b: true, n: 1 },
    { a: [1, 0, 1], b: true, type: 'say' },
  ];
  for (const value of invalid) {
    expect(parseDownlinkAck(value)).toBeNull();
  }
});

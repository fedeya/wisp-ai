import { Option, Schema } from 'effect';
import { expect, test } from 'vitest';
import { deflateSync } from 'node:zlib';
import { COMPRESSED } from '../src/wire/mailbox.ts';
import { decodeUplink, luaJson, packetSchema } from '../src/wire/protocol.ts';
const decodePacket = Schema.decodeUnknownSync(packetSchema);
const tryDecodePacket = Schema.decodeUnknownOption(packetSchema);

const message = {
  type: 'say',
  chat: 'chat',
  session: 'test-ui',
  seq: 3,
  at: 1234,
  text: '¿Qué hago ahora? Frost Nova ❄',
};

test('WoW empty-table telemetry does not prevent hello, poll or user packets from reaching the bridge', () => {
  for (const type of ['hello', 'poll', 'say'] as const) {
    const result = decodePacket({ ...message, type, transport: [] });
    expect(result.type).toBe(type);
    expect(result.transport).toStrictEqual({});
  }
  const delivery = { messageId: 'msg', ms: 1200 };
  expect(decodePacket({ ...message, transport: { delivery } }).transport).toStrictEqual({
    delivery,
  });
  expect(Option.isSome(tryDecodePacket({ ...message, transport: ['invalid'] }))).toBe(false);
});
test('packet operations validate their required fields before reaching the bridge', () => {
  expect(Option.isSome(tryDecodePacket({ ...message, type: 'unknown_operation' }))).toBe(false);
  expect(Option.isSome(tryDecodePacket({ ...message, chat: undefined }))).toBe(false);
  expect(Option.isSome(tryDecodePacket({ ...message, type: 'routine_action' }))).toBe(false);
  expect(
    Option.isSome(
      tryDecodePacket({
        ...message,
        type: 'capability_set',
        key: 'tool:query_character',
        enabled: 'false',
      }),
    ),
  ).toBe(false);
  expect(
    Option.isSome(
      tryDecodePacket({ ...message, type: 'state_result', requestId: 'request', data: {} }),
    ),
  ).toBe(true);
});
test('payload strings cannot terminate the Lua long string', () => {
  const payload = luaJson(JSON.stringify({ text: ']=] ]] ]==] print("bad")' }));
  expect(payload.startsWith('WispAI_Receive([===[')).toBeTruthy();
});
test('uplink messages decode as an acknowledgement or a packet, and anything else is dropped', () => {
  const uplink = (body: Buffer, flags = 0) => ({ generation: 1, lastSequence: 0, flags, body });
  const ack = { a: [1, 0, 5], b: true };
  expect(decodeUplink(uplink(Buffer.from(JSON.stringify(ack))))).toEqual({ kind: 'ack', ack });
  expect(decodeUplink(uplink(Buffer.from(JSON.stringify(message))))).toMatchObject({
    kind: 'packet',
    packet: { type: 'say', text: message.text },
  });
  expect(decodeUplink(uplink(deflateSync(JSON.stringify(message)), COMPRESSED))).toMatchObject({
    kind: 'packet',
  });
  // An acknowledgement is only read from an uncompressed message.
  expect(decodeUplink(uplink(deflateSync(JSON.stringify(ack)), COMPRESSED))).toBeUndefined();
  for (const text of ['{"type":"say"', 'not json', '', JSON.stringify({ type: 'unknown' })]) {
    expect(decodeUplink(uplink(Buffer.from(text)))).toBeUndefined();
  }
  expect(decodeUplink(uplink(Buffer.from('not zlib'), COMPRESSED))).toBeUndefined();
});

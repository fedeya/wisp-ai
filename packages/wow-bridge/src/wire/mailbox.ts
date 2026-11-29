// @effect-migrated
// Wisp v2 framing. Independent of the original helper-stream wire format.
import { Result, Schema } from 'effect';
import { crc32, inflateSync } from 'node:zlib';

/** A frame or message that the mailbox cannot encode, publish or inflate. */
export class MailboxError extends Schema.TaggedError<MailboxError>()('MailboxError', {
  message: Schema.String,
}) {}

const failure = (message: string) => Result.fail(new MailboxError({ message }));

export const UPLINK_KIND = 1;
export const DOWNLINK_KIND = 2;
export const COMPACT_ACK_KIND = 3;
export const COMPACT_DOWNLINK_KIND = 4;
export type MailboxKind =
  | typeof UPLINK_KIND
  | typeof DOWNLINK_KIND
  | typeof COMPACT_ACK_KIND
  | typeof COMPACT_DOWNLINK_KIND;
/** The lanes that carry messages. Compact acknowledgements are individual frames. */
export type MessageKind = Exclude<MailboxKind, typeof COMPACT_ACK_KIND>;
export const FIRST = 1;
export const LAST = 2;
export const COMPRESSED = 4;
export const UPLINK_BITS = 768;
export const DOWNLINK_BITS = 384;
export const HEADER_BYTES = 12;
export const CRC_BYTES = 4;
export const MAX_ENCODED_BYTES = 65536;
export const MAX_DECODED_BYTES = 1024 * 1024;

export const UPLINK_HELPERS: readonly string[] = Object.freeze(
  Array.from({ length: UPLINK_BITS }, (_, i) => `WispAI_S${String(i + 257).padStart(4, '0')}`),
);
export const DOWNLINK_HELPERS: readonly string[] = Object.freeze([
  ...Array.from({ length: 128 }, (_, i) => `WispAI_B${String(i + 1).padStart(3, '0')}`),
  ...Array.from({ length: 256 }, (_, i) => `WispAI_S${String(i + 1).padStart(4, '0')}`),
]);
const uplinkIndices = new Map(UPLINK_HELPERS.map((name, i) => [name, i]));
const downlinkIndices = new Map(DOWNLINK_HELPERS.map((name, i) => [name, i]));

export const uplinkHelper = (bitIndex: number) => UPLINK_HELPERS[bitIndex];
export const downlinkHelper = (bitIndex: number) => DOWNLINK_HELPERS[bitIndex];

const laneBytes = {
  [UPLINK_KIND]: UPLINK_BITS / 8,
  [DOWNLINK_KIND]: DOWNLINK_BITS / 8,
  [COMPACT_ACK_KIND]: HEADER_BYTES + CRC_BYTES,
  [COMPACT_DOWNLINK_KIND]: DOWNLINK_BITS / 8,
} satisfies Record<MailboxKind, number>;

export const frameBytes = (kind: MailboxKind) => laneBytes[kind];

export const payloadBytes = (kind: MailboxKind) => frameBytes(kind) - HEADER_BYTES - CRC_BYTES;

export interface MailboxFrame {
  kind: MailboxKind;
  flags: number;
  generation: number;
  sequence: number;
  payload: Buffer;
}

export interface MailboxMessage {
  generation: number;
  lastSequence: number;
  flags: number;
  body: Buffer;
}

export function encodeFrame(
  frame: Omit<MailboxFrame, 'payload'> & { payload: Uint8Array },
): Result.Result<Buffer<ArrayBuffer>, MailboxError> {
  const size = frameBytes(frame.kind);
  if (
    !Number.isInteger(frame.generation) ||
    frame.generation < 1 ||
    frame.generation > 0xffffffff ||
    !Number.isInteger(frame.sequence) ||
    frame.sequence < 0 ||
    frame.sequence > 0xffff ||
    !Number.isInteger(frame.flags) ||
    frame.flags < 0 ||
    frame.flags > (frame.kind === COMPACT_ACK_KIND ? 3 : 7) ||
    (frame.flags & ~7) !== 0 ||
    frame.payload.length > payloadBytes(frame.kind)
  ) {
    return failure('Invalid Wisp mailbox frame');
  }
  const bytes = Buffer.alloc(size);
  bytes.write('W2', 0, 'ascii');
  bytes[2] = frame.kind;
  bytes[3] = frame.flags;
  bytes.writeUInt32BE(frame.generation, 4);
  bytes.writeUInt16BE(frame.sequence, 8);
  bytes.writeUInt16BE(frame.payload.length, 10);
  bytes.set(frame.payload, HEADER_BYTES);
  bytes.writeUInt32BE(crc32(bytes.subarray(0, -CRC_BYTES)), size - CRC_BYTES);
  return Result.succeed(bytes);
}

export function decodeFrame(input: Uint8Array): MailboxFrame | null {
  if (
    input.length !== UPLINK_BITS / 8 &&
    input.length !== DOWNLINK_BITS / 8 &&
    input.length !== HEADER_BYTES + CRC_BYTES
  ) {
    return null;
  }
  const bytes = Buffer.from(input);
  if (
    bytes[0] !== 87 ||
    bytes[1] !== 50 ||
    (bytes[2] !== UPLINK_KIND &&
      bytes[2] !== DOWNLINK_KIND &&
      bytes[2] !== COMPACT_ACK_KIND &&
      bytes[2] !== COMPACT_DOWNLINK_KIND)
  ) {
    return null;
  }
  const kind = bytes[2];
  const flags = bytes.readUInt8(3);
  const length = bytes.readUInt16BE(10);
  if (
    bytes.length !== frameBytes(kind) ||
    (flags & (kind === COMPACT_ACK_KIND ? ~3 : ~7)) !== 0 ||
    bytes.readUInt32BE(4) === 0 ||
    length > payloadBytes(kind) ||
    bytes.readUInt32BE(bytes.length - CRC_BYTES) !== crc32(bytes.subarray(0, -CRC_BYTES))
  ) {
    return null;
  }
  // Noncanonical padding can conceal writer bugs and stale mixed-frame content.
  for (let i = HEADER_BYTES + length; i < bytes.length - CRC_BYTES; i++) {
    if (bytes[i] !== 0) {
      return null;
    }
  }
  return {
    kind,
    flags,
    generation: bytes.readUInt32BE(4),
    sequence: bytes.readUInt16BE(8),
    payload: bytes.subarray(HEADER_BYTES, HEADER_BYTES + length),
  };
}

function readLane(text: string, indices: ReadonlyMap<string, number>): Buffer | null {
  // Helpers are enabled by default in their TOCs. WoW can omit entries whose
  // state has never been explicitly changed from that default.
  const bytes = Buffer.alloc(indices.size / 8, 255);
  const seen = new Set<number>();
  for (const [, name, value] of text.matchAll(/^([^:\r\n]+):([^\r\n]*)/gm)) {
    // Both groups take part in every match; only an unknown helper name is skipped.
    const index = name === undefined ? undefined : indices.get(name);
    if (index === undefined || value === undefined) {
      continue;
    }
    const state = value.trim();
    if (seen.has(index) || (state !== 'enabled' && state !== 'disabled')) {
      return null;
    }
    seen.add(index);
    if (state === 'disabled') {
      bytes.writeUInt8(bytes.readUInt8(index >> 3) & ~(1 << (index % 8)), index >> 3);
    }
  }
  return bytes;
}

export const readUplink = (text: string) => readLane(text, uplinkIndices);
export const readDownlink = (text: string) => readLane(text, downlinkIndices);

/**
 * Drops the later lines of a helper the file lists more than once and keeps the
 * first, in place. WoW can write a helper twice and the lane cannot be read until
 * one copy is gone. Only lines named like a helper of the lane are candidates.
 */
function dropRepeats(text: string, indices: ReadonlyMap<string, number>) {
  const seen = new Set<number>();
  const removed: string[] = [];
  const kept = text.replaceAll(
    /^([^:\r\n]+):[^\r\n]*(?:\r\n|\n|\r)?/gm,
    (line: string, name: string) => {
      const index = indices.get(name);
      if (index === undefined) {
        return line;
      }
      if (!seen.has(index)) {
        seen.add(index);
        return line;
      }
      removed.push(name);
      return '';
    },
  );
  return { text: kept, removed };
}

export const repeatedDownlinkHelpers = (text: string) => dropRepeats(text, downlinkIndices).removed;

function replaceLane(
  original: string,
  frame: Uint8Array,
  indices: ReadonlyMap<string, number>,
): Result.Result<string, MailboxError> {
  if (frame.length !== indices.size / 8) {
    return failure('Wrong Wisp mailbox frame size');
  }
  // The size check puts every helper's byte inside the frame.
  const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  const helperState = (index: number) =>
    bytes.readUInt8(index >> 3) & (1 << (index % 8)) ? 'enabled' : 'disabled';
  const { text } = dropRepeats(original, indices);
  const seen = new Set<number>();
  let result = text.replace(/^([^:\r\n]+):[^\r\n]*/gm, (line: string, name: string) => {
    const index = indices.get(name);
    if (index === undefined) {
      return line;
    }
    seen.add(index);
    return `${name}: ${helperState(index)}`;
  });
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  for (const [name, index] of indices) {
    if (!seen.has(index)) {
      if (result && !result.endsWith('\n')) {
        result += newline;
      }
      result += `${name}: ${helperState(index)}${newline}`;
    }
  }
  return Result.succeed(result);
}

export const replaceDownlink = (text: string, frame: Uint8Array) =>
  replaceLane(text, frame, downlinkIndices);
export const replaceUplink = (text: string, frame: Uint8Array) =>
  replaceLane(text, frame, uplinkIndices);

export function encodeMessage(
  body: Uint8Array,
  kind: MessageKind,
  generation: number,
  firstSequence = 0,
  compressed = false,
): Result.Result<[Buffer<ArrayBuffer>, ...Buffer<ArrayBuffer>[]], MailboxError> {
  if (
    body.length > MAX_ENCODED_BYTES ||
    !Number.isInteger(firstSequence) ||
    firstSequence < 0 ||
    firstSequence > 0xffff
  ) {
    return failure('Invalid Wisp mailbox message length or initial sequence');
  }
  const capacity = payloadBytes(kind);
  const count = Math.max(1, Math.ceil(body.length / capacity));
  const frame = (index: number) =>
    encodeFrame({
      kind,
      generation,
      sequence: (firstSequence + index) & 0xffff,
      flags:
        (index === 0 ? FIRST : 0) |
        (index === count - 1 ? LAST : 0) |
        (compressed ? COMPRESSED : 0),
      payload: body.subarray(index * capacity, (index + 1) * capacity),
    });
  // Even an empty body takes one frame, so a message always has a first frame.
  return Result.all([
    frame(0),
    ...Array.from({ length: count - 1 }, (_, index) => frame(index + 1)),
  ]);
}

/** The message a decoder is assembling, from its FIRST frame to the latest one. */
interface Assembly {
  sequence: number;
  flags: number;
  parts: Buffer[];
  size: number;
}

/** Reassembles one message at a time; packet/application ACK semantics live above it. */
export class MailboxDecoder {
  readonly kind: MessageKind;
  private lastRaw?: Buffer;
  private generation?: number;
  private retired = new Set<number>();
  private assembly?: Assembly;

  constructor(kind: MessageKind) {
    this.kind = kind;
  }

  reset() {
    this.lastRaw = undefined;
    this.generation = undefined;
    this.retired.clear();
    this.assembly = undefined;
  }

  baseline(bytes: Uint8Array) {
    this.reset();
    const frame = decodeFrame(bytes);
    if (frame?.kind === this.kind) {
      this.lastRaw = Buffer.from(bytes);
      this.generation = frame.generation;
    }
  }

  add(input: Uint8Array): MailboxMessage | null {
    const frame = decodeFrame(input);
    if (!frame || frame.kind !== this.kind || this.retired.has(frame.generation)) {
      return null;
    }
    const bytes = Buffer.from(input);
    if (this.lastRaw?.equals(bytes)) {
      return null;
    }
    this.lastRaw = bytes;
    let assembly = this.assembly;
    this.assembly = undefined;
    if ((frame.flags & FIRST) !== 0) {
      if (this.generation !== undefined && this.generation !== frame.generation) {
        this.retired.add(this.generation);
        // Bounded stale-generation protection, in addition to application session/seq checks.
        if (this.retired.size > 16) {
          const oldest = this.retired.values().next();
          if (!oldest.done) this.retired.delete(oldest.value);
        }
      }
      this.generation = frame.generation;
      assembly = { sequence: frame.sequence, flags: frame.flags & COMPRESSED, parts: [], size: 0 };
    } else if (
      !assembly ||
      frame.generation !== this.generation ||
      frame.sequence !== ((assembly.sequence + 1) & 0xffff) ||
      (frame.flags & COMPRESSED) !== assembly.flags
    ) {
      return null;
    }
    assembly.size += frame.payload.length;
    if (assembly.size > MAX_ENCODED_BYTES) {
      return null;
    }
    assembly.sequence = frame.sequence;
    assembly.parts.push(frame.payload);
    if ((frame.flags & LAST) === 0) {
      this.assembly = assembly;
      return null;
    }
    return {
      generation: frame.generation,
      lastSequence: frame.sequence,
      flags: assembly.flags,
      body: Buffer.concat(assembly.parts, assembly.size),
    };
  }
}

export function inflateMessage(
  message: Pick<MailboxMessage, 'body' | 'flags'>,
): Result.Result<Buffer, MailboxError> {
  if (message.body.length > MAX_ENCODED_BYTES) {
    return failure('Wisp mailbox message exceeds encoded limit');
  }
  if ((message.flags & COMPRESSED) === 0) {
    return Result.succeed(Buffer.from(message.body));
  }
  // zlib throws on a corrupt stream and on output past the decoded limit.
  return Result.try({
    try: () => inflateSync(message.body, { maxOutputLength: MAX_DECODED_BYTES }),
    catch: (cause) =>
      new MailboxError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });
}

import { Schema } from 'effect';
import { assert } from 'vitest';
import { decodeFrame, readDownlink, readUplink } from '../src/wire/mailbox.ts';
import type { MailboxFrame } from '../src/wire/mailbox.ts';

/** The downlink lane of an AddOns.txt, failing the test when the file has none. */
export function downlinkOf(text: string): Buffer {
  const lane = readDownlink(text);
  assert(lane !== null, 'AddOns.txt has no downlink lane');
  return lane;
}

/** The uplink lane of an AddOns.txt, failing the test when the file has none. */
export function uplinkOf(text: string): Buffer {
  const lane = readUplink(text);
  assert(lane !== null, 'AddOns.txt has no uplink lane');
  return lane;
}

/** The mailbox frame in a lane, failing the test when it is not a valid frame. */
export function frameOf(lane: Uint8Array): MailboxFrame {
  const frame = decodeFrame(lane);
  assert(frame !== null, 'the lane holds no valid mailbox frame');
  return frame;
}

/** The item at `index`, failing the test when the list is shorter. */
export function at<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  assert(item !== undefined, `expected an item at index ${index}, found ${items.length} items`);
  return item;
}

/** The fields a downlink envelope can carry: a complete state or a patch against a base. */
const Envelope = Schema.Struct({
  r: Schema.Number,
  b: Schema.optional(Schema.Number),
  s: Schema.optional(Schema.Unknown),
  p: Schema.optional(Schema.Array(Schema.Unknown)),
});

/** Parses the JSON text of a downlink envelope. */
export const parseEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(Envelope));

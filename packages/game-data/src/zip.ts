// @effect-migrated
import { Effect, Predicate, Schema } from 'effect';
import { inflateRawSync } from 'node:zlib';

/** The bytes are not a zip archive this reader can unpack. */
export class ZipArchiveError extends Schema.TaggedError<ZipArchiveError>()('ZipArchiveError', {
  message: Schema.String,
}) {}

// Reads and inflation throw on a truncated or corrupt archive.
const read = <A>(operation: () => A): Effect.Effect<A, ZipArchiveError> =>
  Effect.try({
    try: operation,
    catch: (cause) =>
      new ZipArchiveError({ message: Predicate.isError(cause) ? cause.message : String(cause) }),
  });

// The files of a .zip archive by path, read from its central directory.
// Handles stored and deflated entries, which is what addon archives use.
export const unzip = Effect.fn('Zip.unzip')(function* (
  archive: Buffer,
): Effect.fn.Return<Map<string, Buffer>, ZipArchiveError> {
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) {
    return yield* new ZipArchiveError({
      message: 'Not a zip archive: no end of central directory',
    });
  }
  const count = yield* read(() => archive.readUInt16LE(end + 10));
  let offset = yield* read(() => archive.readUInt32LE(end + 16));
  const files = new Map<string, Buffer>();
  for (let index = 0; index < count; index++) {
    const at = offset;
    if ((yield* read(() => archive.readUInt32LE(at))) !== 0x02014b50) {
      return yield* new ZipArchiveError({ message: 'Malformed zip central directory' });
    }
    const method = yield* read(() => archive.readUInt16LE(at + 10));
    const compressed = yield* read(() => archive.readUInt32LE(at + 20));
    const nameLength = yield* read(() => archive.readUInt16LE(at + 28));
    const extraLength = yield* read(() => archive.readUInt16LE(at + 30));
    const commentLength = yield* read(() => archive.readUInt16LE(at + 32));
    const local = yield* read(() => archive.readUInt32LE(at + 42));
    // Archives made on Windows may separate folders with backslashes.
    const name = archive.toString('utf8', at + 46, at + 46 + nameLength).replaceAll('\\', '/');
    offset += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) {
      continue;
    }
    const start =
      local +
      30 +
      (yield* read(() => archive.readUInt16LE(local + 26))) +
      (yield* read(() => archive.readUInt16LE(local + 28)));
    const data = archive.subarray(start, start + compressed);
    if (method === 0) {
      files.set(name, Buffer.from(data));
    } else if (method === 8) {
      files.set(name, yield* read(() => inflateRawSync(data)));
    } else {
      return yield* new ZipArchiveError({
        message: `Unsupported zip compression ${method} for ${name}`,
      });
    }
  }
  return files;
});

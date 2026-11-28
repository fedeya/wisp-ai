// @effect-migrated
import { Effect, Schema } from 'effect';

// Writes plain data as a Lua 5.1 table literal with sorted keys, so a
// regeneration only changes the lines whose game data changed.
export type LuaValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly LuaValue[]
  | LuaTable;
export interface LuaTable {
  [key: string]: LuaValue;
}

/** The data cannot be written as Lua: a number with no Lua literal, or a name that is not an identifier. */
export class LuaWriteError extends Schema.TaggedError<LuaWriteError>()('LuaWriteError', {
  message: Schema.String,
}) {}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEYWORDS = new Set(
  'and break do else elseif end false for function if in local nil not or repeat return then true until while'.split(
    ' ',
  ),
);

function key(name: string): string {
  if (/^-?\d+$/.test(name)) {
    return `[${name}]`;
  }
  return IDENTIFIER.test(name) && !KEYWORDS.has(name) ? name : `[${luaString(name)}]`;
}

export function luaString(value: string): string {
  return (
    '"' +
    value.replace(/[\\"\n\r\0]/g, (char) =>
      char === '\n' ? '\\n' : char === '\r' ? '\\r' : char === '\0' ? '\\0' : '\\' + char,
    ) +
    '"'
  );
}

const scalar = (value: string | number | boolean): Effect.Effect<string, LuaWriteError> => {
  if (typeof value === 'string') {
    return Effect.succeed(luaString(value));
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    return Effect.fail(new LuaWriteError({ message: `Cannot write ${value} to Lua` }));
  }
  return Effect.succeed(String(value));
};

// Array.isArray does not narrow a readonly array out of a union.
export function isList(value: LuaValue): value is readonly LuaValue[] {
  return Array.isArray(value);
}

// Tables that fit in the line (StyLua's 100 columns, counting what precedes
// the value and a trailing comma) stay on one line; others put one entry per line.
export const luaValue = Effect.fn('Lua.luaValue')(function* (
  value: LuaValue,
  indent: string = '',
  before: number = indent.length,
): Effect.fn.Return<string, LuaWriteError> {
  if (value === null || value === undefined) {
    return 'nil';
  }
  if (typeof value !== 'object') {
    return yield* scalar(value);
  }
  const inner = indent + '    ';
  const entries = isList(value)
    ? yield* Effect.forEach(value, (item) => luaValue(item, inner))
    : yield* Effect.forEach(
        Object.keys(value)
          .filter((name) => value[name] !== undefined && value[name] !== null)
          .sort((a, b) => {
            const na = Number(a);
            const nb = Number(b);
            return Number.isInteger(na) && Number.isInteger(nb)
              ? na - nb
              : a < b
                ? -1
                : a > b
                  ? 1
                  : 0;
          }),
        (name) =>
          luaValue(value[name], inner, inner.length + key(name).length + 3).pipe(
            Effect.map((written) => `${key(name)} = ${written}`),
          ),
      );
  const line = `{ ${entries.join(', ')} }`;
  if (!entries.length) {
    return '{}';
  }
  if (before + line.length + 1 <= 100 && !line.includes('\n')) {
    return line;
  }
  return `{\n${entries.map((entry) => inner + entry + ',').join('\n')}\n${indent}}`;
});

// A generated addon file: header comment, then ns.Data.<name> = <value>.
export const luaModule = Effect.fn('Lua.luaModule')(function* (
  name: string,
  header: string[],
  value: LuaValue,
) {
  if (!IDENTIFIER.test(name)) {
    return yield* new LuaWriteError({ message: `Invalid data name ${name}` });
  }
  const written = yield* luaValue(value, '', `ns.Data.${name} = `.length);
  return [
    ...header.map((line) => `-- ${line}`.trimEnd()),
    'local _, ns = ...',
    '',
    `ns.Data.${name} = ${written}`,
    '',
  ].join('\n');
});

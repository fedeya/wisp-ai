import { readFileSync } from 'node:fs';
import { types } from 'node:util';
import fengari from 'fengari';
import type { LuaState } from 'fengari';
import { Schema } from 'effect';

/**
 * A typed Lua VM for the transport tests. Fengari has no types and its stack
 * API returns whatever Lua holds, so this module owns every call into it:
 * tests write JavaScript values in, read decoded values out, and register host
 * functions without touching the stack.
 */

const { lua, lauxlib, lualib, to_luastring, to_jsstring } = fengari;
const { isUint8Array } = types;

/** What a Lua value becomes in JavaScript: the shape of the game's JSON. */
export type LuaValue = Schema.Json;

/** The JSON text a Lua value was serialized to, decoded. */
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** Decodes JSON text the way the game's `DeserializeJSON` produces Lua values. */
export const parseJson = (text: string): LuaValue => decodeJson(text);

const repositoryRoot = new URL('../../', import.meta.url);

/** The text of a file of the repository, given its path from the root. */
const readRepositoryFile = (path: string) => readFileSync(new URL(path, repositoryRoot), 'utf8');

// Table keys are converted on every access; the same few hundred helper names
// are read over and over.
const luaStrings = new Map<string, Uint8Array>();
const luaString = (text: string) => {
  const cached = luaStrings.get(text);
  if (cached) {
    return cached;
  }
  const converted = to_luastring(text);
  luaStrings.set(text, converted);
  return converted;
};

/** The message Lua left on top of the stack after a failed call. */
const errorOnTop = (state: LuaState) => {
  const message = lua.lua_tolstring(state, -1);
  return new Error(message ? to_jsstring(message) : 'Lua raised a non-string error');
};

/** Pushes a JavaScript value as Lua data; arrays become sequences. */
function pushValue(state: LuaState, value: unknown) {
  if (value === null || value === undefined) {
    lua.lua_pushnil(state);
  } else if (typeof value === 'boolean') {
    lua.lua_pushboolean(state, value);
  } else if (typeof value === 'number') {
    // Match integral ID formatting in WoW's Lua 5.1 numeric model.
    if (Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31) {
      lua.lua_pushinteger(state, value);
    } else {
      lua.lua_pushnumber(state, value);
    }
  } else if (typeof value === 'string') {
    lua.lua_pushstring(state, to_luastring(value));
  } else if (Array.isArray(value)) {
    lua.lua_createtable(state, value.length, 0);
    for (let index = 0; index < value.length; index++) {
      pushValue(state, value[index]);
      lua.lua_rawseti(state, -2, index + 1);
    }
  } else if (typeof value === 'object') {
    lua.lua_newtable(state);
    for (const entry of Object.entries(value)) {
      pushValue(state, entry[1]);
      lua.lua_setfield(state, -2, luaString(entry[0]));
    }
  } else {
    throw new TypeError(`Cannot pass a ${typeof value} to Lua`);
  }
}

/** Reads the Lua value at `index` as JSON-shaped data; functions and userdata are refused. */
function readValue(state: LuaState, index: number): LuaValue {
  const type = lua.lua_type(state, index);
  if (type === lua.LUA_TNIL) {
    return null;
  }
  if (type === lua.LUA_TBOOLEAN) {
    return lua.lua_toboolean(state, index);
  }
  if (type === lua.LUA_TNUMBER) {
    return lua.lua_tonumber(state, index);
  }
  if (type === lua.LUA_TSTRING) {
    return to_jsstring(readBytes(state, index));
  }
  if (type !== lua.LUA_TTABLE) {
    throw new TypeError('Not a JSON value');
  }
  const rows = readEntries(state, index);
  // WoW's SerializeJSON also represents an empty Lua table as an array.
  if (
    rows.every(
      ([key]) => typeof key === 'number' && Number.isInteger(key) && key >= 1 && key <= rows.length,
    )
  ) {
    return rows.toSorted(([a], [b]) => Number(a) - Number(b)).map(([, child]) => child);
  }
  return Object.fromEntries(rows);
}

/** The bytes of the Lua string (or number) at `index`. */
function readBytes(state: LuaState, index: number) {
  const bytes = lua.lua_tolstring(state, index);
  if (bytes === null) {
    throw new TypeError(`Expected a Lua string at stack index ${index}`);
  }
  return bytes;
}

/** Every key and value of the table at `index`. */
function readEntries(state: LuaState, index: number) {
  const table = lua.lua_absindex(state, index);
  const rows: [string | number, LuaValue][] = [];
  lua.lua_pushnil(state);
  while (lua.lua_next(state, table) !== 0) {
    const key = readValue(state, -2);
    if (typeof key !== 'string' && typeof key !== 'number') {
      throw new TypeError('Unexpected Lua table key');
    }
    rows.push([key, readValue(state, -1)]);
    lua.lua_pop(state, 1);
  }
  return rows;
}

/** A Lua table, read and written by string key. */
export interface LuaTable {
  /** The decoded value stored under `key`. */
  readonly get: (key: string) => LuaValue;
  /** Whether Lua considers the value under `key` true: neither nil nor false. */
  readonly flag: (key: string) => boolean;
  readonly set: (key: string, value: unknown) => void;
  /** Sets every pair, locating the table once. */
  readonly setAll: (pairs: Iterable<readonly [string, unknown]>) => void;
  readonly entries: () => readonly (readonly [string | number, LuaValue])[];
  /** Copies every pair of this table into `target`, as Lua's `rawset` would. */
  readonly copyTo: (target: LuaTable) => void;
}

type UseTable = <A>(operate: (table: number) => A) => A;

// How to reach each table's stack slot, so one table can operate on another.
const tableAccess = new WeakMap<LuaTable, UseTable>();

/** A table located by `open`, which pushes nothing or one value that `close` pops. */
const tableAt = (state: LuaState, open: () => number, close: () => void): LuaTable => {
  const withTable: UseTable = (operate) => {
    const table = open();
    try {
      return operate(table);
    } finally {
      close();
    }
  };
  const luaTable: LuaTable = {
    get: (key) =>
      withTable((table) => {
        lua.lua_getfield(state, table, luaString(key));
        const value = readValue(state, -1);
        lua.lua_pop(state, 1);
        return value;
      }),
    flag: (key) =>
      withTable((table) => {
        lua.lua_getfield(state, table, luaString(key));
        const value = lua.lua_toboolean(state, -1);
        lua.lua_pop(state, 1);
        return value;
      }),
    set: (key, value) =>
      withTable((table) => {
        pushValue(state, value);
        lua.lua_setfield(state, table, luaString(key));
      }),
    setAll: (pairs) =>
      withTable((table) => {
        for (const [key, value] of pairs) {
          pushValue(state, value);
          lua.lua_setfield(state, table, luaString(key));
        }
      }),
    entries: () => withTable((table) => readEntries(state, table)),
    copyTo: (target) =>
      withTable((source) => {
        const withTarget = tableAccess.get(target);
        if (!withTarget) {
          throw new TypeError('The target is not a table of this runtime');
        }
        withTarget((destination) => {
          lua.lua_pushnil(state);
          while (lua.lua_next(state, source) !== 0) {
            lua.lua_pushvalue(state, -2);
            lua.lua_pushvalue(state, -2);
            lua.lua_rawset(state, destination);
            lua.lua_pop(state, 1);
          }
        });
      }),
  };
  tableAccess.set(luaTable, withTable);
  return luaTable;
};

/** The arguments Lua passed to a host function. */
export interface LuaArguments {
  /** The argument at the 1-based `position`, decoded as JSON-shaped data. */
  readonly value: (position: number) => LuaValue;
  readonly string: (position: number) => string;
  /** The raw bytes of a string argument, which need not be text. */
  readonly bytes: (position: number) => Uint8Array;
  readonly number: (position: number) => number;
  /** A table argument that the host function can read and change in place. */
  readonly table: (position: number) => LuaTable;
}

/**
 * A host function Lua can call. A value is returned to Lua (bytes as a Lua
 * string, `null` as nil); `undefined` returns nothing.
 */
export type LuaHostFunction = (args: LuaArguments) => LuaValue | Uint8Array | undefined;

/** A fresh Lua 5.3 VM with the standard libraries. */
export interface LuaRuntime {
  /** Runs Lua source, throwing the Lua error message when it fails. */
  readonly run: (source: string) => void;
  /** Runs a Lua file of the repository, given its path from the root. */
  readonly runFile: (path: string) => void;
  /** Runs an addon source file the way WoW does: with the addon name and the shared `ns` table. */
  readonly loadAddonFile: (file: string) => void;
  readonly defineFunction: (name: string, fn: LuaHostFunction) => void;
  readonly setGlobal: (name: string, value: unknown) => void;
  readonly getGlobal: (name: string) => LuaValue;
  /** The bytes of a Lua string global. */
  readonly getGlobalBytes: (name: string) => Buffer;
  readonly globalTable: (name: string) => LuaTable;
  /** Calls a global Lua function with `args` and returns its single result. */
  readonly callGlobal: (name: string, ...args: readonly unknown[]) => LuaValue;
  readonly close: () => void;
}

export function createLuaRuntime(): LuaRuntime {
  const state = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(state);

  const run = (source: string) => {
    if (lauxlib.luaL_dostring(state, luaString(source)) !== lua.LUA_OK) {
      throw errorOnTop(state);
    }
  };

  const argumentsOf = (): LuaArguments => ({
    value: (position) => readValue(state, position),
    string: (position) => to_jsstring(readBytes(state, position)),
    bytes: (position) => readBytes(state, position),
    number: (position) => lua.lua_tonumber(state, position),
    table: (position) =>
      tableAt(
        state,
        () => position,
        () => undefined,
      ),
  });

  return {
    run,
    runFile: (path) => {
      run(readRepositoryFile(path));
    },
    loadAddonFile: (file) => {
      run(
        `assert(load(${JSON.stringify(readRepositoryFile(`addon/WispAI/${file}`))}))('WispAI',ns)`,
      );
    },
    defineFunction: (name, fn) => {
      lua.lua_pushcfunction(state, () => {
        try {
          const result = fn(argumentsOf());
          if (result === undefined) {
            return 0;
          }
          if (isUint8Array(result)) {
            lua.lua_pushlstring(state, result, result.length);
          } else {
            pushValue(state, result);
          }
          return 1;
        } catch (error) {
          // The message is a format string for Lua, so a literal % is doubled.
          const message = error instanceof Error ? error.message : String(error);
          return lauxlib.luaL_error(state, luaString(message.replaceAll('%', '%%')));
        }
      });
      lua.lua_setglobal(state, luaString(name));
    },
    setGlobal: (name, value) => {
      pushValue(state, value);
      lua.lua_setglobal(state, luaString(name));
    },
    getGlobal: (name) => {
      lua.lua_getglobal(state, luaString(name));
      try {
        return readValue(state, -1);
      } finally {
        lua.lua_pop(state, 1);
      }
    },
    getGlobalBytes: (name) => {
      lua.lua_getglobal(state, luaString(name));
      try {
        return Buffer.from(readBytes(state, -1));
      } finally {
        lua.lua_pop(state, 1);
      }
    },
    globalTable: (name) =>
      tableAt(
        state,
        () => {
          lua.lua_getglobal(state, luaString(name));
          return lua.lua_absindex(state, -1);
        },
        () => {
          lua.lua_pop(state, 1);
        },
      ),
    callGlobal: (name, ...args) => {
      lua.lua_getglobal(state, luaString(name));
      for (const arg of args) {
        pushValue(state, arg);
      }
      if (lua.lua_pcall(state, args.length, 1, 0) !== lua.LUA_OK) {
        throw errorOnTop(state);
      }
      try {
        return readValue(state, -1);
      } finally {
        lua.lua_pop(state, 1);
      }
    },
    close: () => {
      lua.lua_close(state);
    },
  };
}

/**
 * Publishes `frame` the way the host does: its bits become the enable state of
 * the downlink helper addons, which the addon's `disk` table stands in for.
 */
export function publishFrame(runtime: LuaRuntime, frame: Buffer, helpers: readonly string[]) {
  runtime
    .globalTable('disk')
    .setAll(
      helpers.map((name, index) => [
        name,
        Boolean(frame.readUInt8(index >> 3) & (1 << (index & 7))),
      ]),
    );
}

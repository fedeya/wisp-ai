// Fengari, the Lua VM in JavaScript, ships without types. This declares the
// slice of its C-API port the transport tests use, once, so every Lua call in
// `tests/addon` is checked by the compiler. Tests go through `lua-runtime.ts`;
// only that module imports `fengari`.
declare module 'fengari' {
  namespace fengari {
    /** A Lua state, which JavaScript can only pass back to Fengari. */
    interface LuaState {
      readonly __luaState: never;
    }

    /** A Lua string: bytes, which are not always valid UTF-8. */
    type LuaString = Uint8Array;

    /** A host function Lua can call; it returns how many results it pushed. */
    type LuaCFunction = (state: LuaState) => number;

    interface Lua {
      readonly LUA_OK: number;
      readonly LUA_TNIL: number;
      readonly LUA_TBOOLEAN: number;
      readonly LUA_TNUMBER: number;
      readonly LUA_TSTRING: number;
      readonly LUA_TTABLE: number;
      lua_absindex(state: LuaState, index: number): number;
      lua_close(state: LuaState): void;
      lua_createtable(state: LuaState, arrayLength: number, recordLength: number): void;
      lua_getfield(state: LuaState, index: number, key: LuaString): number;
      lua_getglobal(state: LuaState, name: LuaString): number;
      lua_newtable(state: LuaState): void;
      /** Pops a key and pushes the next key and value, or returns 0 at the end. */
      lua_next(state: LuaState, index: number): number;
      lua_pcall(
        state: LuaState,
        argumentCount: number,
        resultCount: number,
        handler: number,
      ): number;
      lua_pop(state: LuaState, count: number): void;
      lua_pushboolean(state: LuaState, value: boolean): void;
      lua_pushcfunction(state: LuaState, fn: LuaCFunction): void;
      lua_pushinteger(state: LuaState, value: number): void;
      lua_pushlstring(state: LuaState, bytes: LuaString, length: number): void;
      lua_pushnil(state: LuaState): void;
      lua_pushnumber(state: LuaState, value: number): void;
      lua_pushstring(state: LuaState, value: LuaString): void;
      lua_pushvalue(state: LuaState, index: number): void;
      lua_rawset(state: LuaState, index: number): void;
      lua_rawseti(state: LuaState, index: number, position: number): void;
      lua_setfield(state: LuaState, index: number, key: LuaString): void;
      lua_setglobal(state: LuaState, name: LuaString): void;
      lua_toboolean(state: LuaState, index: number): boolean;
      /** The string at `index`, converting a number in place; null for other types. */
      lua_tolstring(state: LuaState, index: number): LuaString | null;
      lua_tonumber(state: LuaState, index: number): number;
      lua_type(state: LuaState, index: number): number;
    }

    interface LuaAuxiliary {
      luaL_dostring(state: LuaState, source: LuaString): number;
      luaL_error(state: LuaState, message: LuaString): number;
      luaL_loadstring(state: LuaState, source: LuaString): number;
      luaL_newstate(): LuaState;
    }

    interface LuaLibraries {
      luaL_openlibs(state: LuaState): void;
    }
  }

  const fengari: {
    readonly lua: fengari.Lua;
    readonly lauxlib: fengari.LuaAuxiliary;
    readonly lualib: fengari.LuaLibraries;
    readonly to_luastring: (text: string) => fengari.LuaString;
    readonly to_jsstring: (bytes: fengari.LuaString) => string;
  };

  export = fengari;
}

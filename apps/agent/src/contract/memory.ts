// @effect-migrated
import { Context, Schema } from 'effect';
import type { Effect } from 'effect';
import type { HostError } from './errors.ts';

export const MemorySlot = Schema.Literals(['preferences', 'character']);
export type MemorySlot = typeof MemorySlot.Type;

export const MemoryEntry = Schema.Struct({
  key: Schema.String,
  text: Schema.String,
  updatedAt: Schema.String,
});

const memoryKeyPattern = /^[a-zA-Z0-9_-]{1,64}$/u;
export const memoryTextLimit = 1000;
export const MemoryKey = Schema.String.check(Schema.isPattern(memoryKeyPattern));
export const SaveMemoryInput = Schema.Struct({
  key: MemoryKey,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(memoryTextLimit)),
});
export const RemoveMemoryInput = Schema.Struct({ key: MemoryKey });
const save = { ...SaveMemoryInput.fields, operation: Schema.Literal('save') };
const remove = { ...RemoveMemoryInput.fields, operation: Schema.Literal('remove') };
export const MemoryEdit = Schema.Union([Schema.Struct(save), Schema.Struct(remove)]);
export type MemoryEdit = typeof MemoryEdit.Type;

export const MemoryEntries = Schema.Array(MemoryEntry);

type Entries = typeof MemoryEntries.Type;

/** Memory available to an agent session. The host resolves identity and permissions. */
export class Service extends Context.Service<
  Service,
  {
    readonly characterKey: (session: string) => Effect.Effect<string | null, HostError>;
    readonly read: (session: string, slot: MemorySlot) => Effect.Effect<Entries, HostError>;
    readonly update: (
      session: string,
      slot: MemorySlot,
      edit: MemoryEdit,
    ) => Effect.Effect<Entries, HostError>;
  }
>()('@wisp/agent/Memory') {}

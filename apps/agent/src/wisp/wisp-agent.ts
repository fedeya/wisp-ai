// @effect-migrated
import * as NodePath from '@effect/platform-node/NodePath';
import { Context, Duration, Effect, Exit, FileSystem, Layer, Path } from 'effect';
import type { HostError } from '../contract/errors.ts';
import { AgentConfig } from '../config/agent-config.ts';
import { readContent, type AuthoredSkill } from './content.ts';
import { SKILL } from '@wisp/agent/tool';

export interface WispContent {
  /** instructions.md followed by the list of skills the skill tool loads. */
  system: string;
  skills: AuthoredSkill[];
}

function escape(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The system prompt: Wisp's instructions, then each skill's name and description. */
export function systemPrompt(instructions: string, skills: AuthoredSkill[]) {
  if (!skills.length) {
    return instructions.trim();
  }
  const listed = skills
    .map(
      (skill) =>
        `  <skill>\n    <name>${escape(skill.name)}</name>\n    <description>${escape(skill.description)}</description>\n  </skill>`,
    )
    .join('\n');
  return [
    instructions.trim(),
    `<available_skills>\n${listed}\n</available_skills>`,
    `Skills are not tools: to use one, call the \`${SKILL}\` tool with its name. When the player asks about a topic a skill covers, load it without asking first.`,
  ].join('\n\n');
}

/** Wisp's instructions and skills, cached after the first successful load. */
export class WispAgent extends Context.Service<
  WispAgent,
  { readonly content: Effect.Effect<WispContent, HostError> }
>()('@wisp/agent/WispAgent') {}

/** Reads the content through the host's `FileSystem`, with Node's paths. */
export const layer = Layer.effect(
  WispAgent,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { contentRoot } = yield* AgentConfig;
    const load = readContent(contentRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.map(({ instructions, skills }) => ({
        system: systemPrompt(instructions, skills),
        skills,
      })),
    );
    const content = yield* Effect.cachedWithTTL(load, (exit) =>
      Exit.isSuccess(exit) ? Duration.infinity : Duration.zero,
    );
    return WispAgent.of({ content });
  }),
).pipe(Layer.provide(NodePath.layer));

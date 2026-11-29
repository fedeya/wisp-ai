// @effect-migrated
import { Effect, Fiber, Schema } from 'effect';
import type { Scope } from 'effect';
import { HostError } from '@wisp/agent/engine';
import * as ReplyPresentation from '@wisp/agent/contract/reply-presentation';
import { SessionState } from './index.ts';
import type { Chat } from './chat.ts';

/** The host refused a call from an agent tool; the model reads `message`. */
export class ToolCallRefused extends Schema.TaggedError<ToolCallRefused>()('ToolCallRefused', {
  message: Schema.String,
}) {}

/**
 * A host call from an agent tool failed. The model reads the message of what
 * failed as it is, unsanitized, as it did when the calls went over loopback HTTP.
 */
export const hostFailure = (error: unknown) =>
  new HostError({ cause: new Error(error instanceof Error ? error.message : String(error)) });

/**
 * Runs a host call for an agent tool: every failure, a defect included, fails
 * with `hostFailure`, as the server answered every error with its text.
 */
export const agentCall = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, HostError, R> =>
  effect.pipe(
    Effect.mapError(hostFailure),
    Effect.catchDefect((defect) => Effect.fail(hostFailure(defect))),
  );

/**
 * Refuses a request larger than the server's body limit for it, 32 KiB by
 * default: the bytes of the request as the agent's tool sent it, with its session.
 */
export const withinLimit = <Request extends { readonly agentSession: string }>(
  request: Request,
  maxSize = 32_768,
) =>
  new TextEncoder().encode(JSON.stringify(request)).length > maxSize
    ? Effect.fail(new ToolCallRefused({ message: 'Request is too large' }))
    : Effect.void;

/**
 * The working chat of an agent session, on the live connection unless the call
 * is `detached` from the game, such as a hypothetical simulation. A call that
 * `mutates` is refused for automatic suggestions.
 */
export const agentChat = Effect.fnUntraced(function* (
  session: SessionState['Service'],
  agentSession: string,
  options: { readonly detached?: boolean; readonly mutates?: boolean } = {},
) {
  const state = yield* session.get;
  const chat = state.chats.find(
    (chat) => chat.agentSession === agentSession && chat.status === 'working',
  );
  if (
    !chat ||
    (!options.detached && (!state.activeTransport || chat.owner !== state.activeTransport))
  ) {
    return yield* new ToolCallRefused({ message: 'No active connection for this character' });
  }
  if (chat.proactive && options.mutates) {
    return yield* new ToolCallRefused({
      message:
        'Automatic suggestions cannot change settings, memory, panels, macros or map markers',
    });
  }
  return chat;
});

/** Fails with `message` unless `enabled`. */
export const requireEnabled = (enabled: boolean, message: string) =>
  enabled ? Effect.void : Effect.fail(new ToolCallRefused({ message }));

/**
 * Runs `effect` to the end even when its caller stops waiting, as the server
 * finished a request whose agent hung up. Closing `scope` interrupts it.
 */
export const finishing =
  (scope: Scope.Scope) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.flatMap(Effect.forkIn(effect, scope), Fiber.join);

/** The reply of each session's running turn, for the agent's presentations. */
export const presentation = Effect.fnUntraced(function* <E>(
  present: (
    chat: Chat,
    callId: string,
    input: ReplyPresentation.ReplyPresentation,
  ) => Effect.Effect<ReplyPresentation.ReplyPresentation, E>,
) {
  const session = yield* SessionState;
  return ReplyPresentation.Service.of({
    present: Effect.fn('ReplyPresentation.present')(function* (agentSession, callId, input) {
      return yield* agentCall(
        Effect.gen(function* () {
          yield* withinLimit({ agentSession, callId, presentation: input });
          const chat = yield* agentChat(session, agentSession);
          return yield* present(chat, callId, input);
        }),
      );
    }),
  });
});

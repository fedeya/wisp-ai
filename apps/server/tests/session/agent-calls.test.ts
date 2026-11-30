import { expect, it } from '@effect/vitest';
import { Effect, Exit, Fiber, Schema, Scope } from 'effect';
import { replyPresentation } from '@wisp/agent/contract/reply-presentation';
import { TestClock } from 'effect/testing';
import type { HostError } from '@wisp/agent/engine';
import {
  agentCall,
  agentChat,
  finishing,
  initialSession,
  makeAgentPresentation,
  SessionState,
  withinLimit,
} from '#/session';
import { PresentationFailed } from '#/turns';
import { makeTurnReply, newChat } from '#/chat';
import type { Chat } from '#/session';
import { currentChat, sessionState } from '../session-fixture.ts';

const workingChat = (proactive = false): Chat => ({
  ...newChat('chat', 'addon'),
  status: 'working',
  agentSession: 'eve',
  characterKey: 'Realm-Name',
  proactive,
});

const presentation = Schema.decodeUnknownSync(replyPresentation);

/** What the model reads for a failed host call. */
const failureText = <A>(effect: Effect.Effect<A, HostError>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => (error.cause instanceof Error ? error.cause.message : 'not an Error')),
  );

it.effect('a tool call needs the working chat of its session on the live connection', () =>
  Effect.gen(function* () {
    const chat = workingChat();
    const automatic = { ...workingChat(true), agentSession: 'automatic' };
    const session = sessionState({
      ...initialSession([chat, automatic]),
      activeTransport: 'addon',
    });
    const refusal = (agentSession: string, options?: Parameters<typeof agentChat>[2]) =>
      failureText(agentCall(agentChat(session, agentSession, options)));

    expect(yield* agentChat(session, 'eve')).toBe(chat);
    expect(yield* refusal('other')).toBe('No active connection for this character');
    expect(yield* refusal('automatic', { mutates: true })).toBe(
      'Automatic suggestions cannot change settings, memory, panels, macros or map markers',
    );
    expect(yield* agentChat(session, 'automatic')).toBe(automatic);
    yield* session.update((state) => ({ ...state, activeTransport: 'other-addon' }));
    expect(yield* refusal('eve')).toBe('No active connection for this character');
    // A call detached from the game, such as a hypothetical simulation, needs no live connection.
    expect(yield* agentChat(session, 'eve', { detached: true })).toBe(chat);
    yield* session.updateChat(chat.id, (chat) => ({ ...chat, status: 'done' }));
    expect(yield* refusal('eve', { detached: true })).toBe(
      'No active connection for this character',
    );
  }),
);

it.effect('a request over the server’s body limit is refused as it was', () =>
  Effect.gen(function* () {
    expect(
      yield* failureText(
        agentCall(withinLimit({ agentSession: 'eve', title: 'x'.repeat(40_000) })),
      ),
    ).toBe('Request is too large');
    yield* withinLimit({ agentSession: 'eve', title: 'Plan' });
    // The limit counts the request with its session, as the JSON body did.
    const body = JSON.stringify({ agentSession: 'eve', title: '' });
    yield* withinLimit({ agentSession: 'eve', title: 'x'.repeat(32_768 - body.length) });
    expect(
      yield* failureText(
        agentCall(
          withinLimit({ agentSession: 'eve', title: 'x'.repeat(32_768 - body.length + 1) }),
        ),
      ),
    ).toBe('Request is too large');
  }),
);

it.effect('a host failure or defect reaches the model as its message', () =>
  Effect.gen(function* () {
    expect(yield* failureText(agentCall(new PresentationFailed({ message: 'Too late' })))).toBe(
      'Too late',
    );
    expect(yield* failureText(agentCall(Effect.die(Error('Broken'))))).toBe('Broken');
    expect(yield* failureText(agentCall(Effect.die('plain')))).toBe('plain');
  }),
);

it.effect('a finishing call runs to the end after its caller stops waiting', () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    let finished = false;
    const caller = yield* Effect.sleep('1 second').pipe(
      Effect.andThen(Effect.sync(() => (finished = true))),
      finishing(scope),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    yield* Fiber.interrupt(caller);
    yield* TestClock.adjust('1 second');
    expect(finished).toBe(true);
    yield* Scope.close(scope, Exit.void);
  }),
);

it.effect('presentations reach the running turn of the session’s chat only', () =>
  Effect.gen(function* () {
    const chat: Chat = {
      ...newChat('presentation', 'addon'),
      status: 'working',
      agentSession: 'eve',
    };
    const session = sessionState({ ...initialSession([chat]), activeTransport: 'addon' });
    const turn = yield* makeTurnReply(chat).pipe(Effect.provideService(SessionState, session));
    const presented: string[] = [];
    const reply = yield* makeAgentPresentation((_chat, callId, input) =>
      Effect.sync(() => presented.push(callId)).pipe(
        Effect.andThen(turn.accept(callId, input)),
        Effect.mapError(({ message }) => new PresentationFailed({ message })),
      ),
    ).pipe(Effect.provideService(SessionState, session));
    const input = presentation({ references: { nova: { kind: 'spell', id: 122, label: 'Nova' } } });
    yield* Effect.addFinalizer(() => turn.finish);
    /** The engine's event for the presentation call `callId`. */
    const call = (type: string, callId: string, data: Record<string, unknown> = {}) =>
      turn.apply({
        type,
        data: { callId, capability: { kind: 'tool', name: 'wisp__present_ui' }, ...data },
      });

    expect(yield* failureText(reply.present('other', 'one', input))).toBe(
      'No active connection for this character',
    );
    yield* session.update((state) => ({ ...state, activeTransport: 'other-addon' }));
    expect(yield* failureText(reply.present('eve', 'one', input))).toBe(
      'No active connection for this character',
    );
    yield* session.update((state) => ({ ...state, activeTransport: 'addon' }));
    expect(presented).toEqual([]);
    yield* call('call.requested', 'one');
    const accepted = yield* reply.present('eve', 'one', input);
    expect(accepted).toEqual(input);
    yield* call('call.settled', 'one', { output: accepted, outcome: 'completed' });
    yield* call('call.requested', 'two');
    expect(
      yield* failureText(
        reply.present(
          'eve',
          'two',
          presentation({ references: { nova: { kind: 'spell', id: 116, label: 'Frostbolt' } } }),
        ),
      ),
    ).toContain('already identifies something else');
    const shown = currentChat(session, chat.id);
    expect(shown?.messages[0]?.references?.nova).toMatchObject({ id: 122 });
    expect(shown?.activity).toEqual([]);
  }).pipe(Effect.scoped),
);

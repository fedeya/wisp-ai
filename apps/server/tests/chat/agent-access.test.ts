import { expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { CapabilitySettings } from '#/capabilities';
import { initialSession, SessionState } from '#/session';
import * as TitleAccess from '../../src/chat/agent-access.ts';
import { newChat } from '../../src/chat/chat-lifecycle.ts';
import { currentChat, sessionState } from '../session-fixture.ts';

it.effect('the agent renames its working chat and commits the title once titles are on', () => {
  const chat = { ...newChat('chat', 'addon'), status: 'working' as const, agentSession: 'eve' };
  let commits = 0;
  let enabled = false;
  const session = sessionState({ ...initialSession([chat]), activeTransport: 'addon' }, () => {
    commits++;
  });
  return Effect.gen(function* () {
    const titles = yield* TitleAccess.make();
    const refused = yield* Effect.flip(titles.rename('eve', 'Plan'));
    expect(refused.cause).toEqual(Error('Conversation titles are disabled in Settings'));
    enabled = true;
    expect(yield* titles.rename('eve', '  Raid   plan  ')).toEqual({ title: 'Raid plan' });
    expect(currentChat(session, 'chat')).toMatchObject({
      title: 'Raid plan',
      titleGenerated: true,
    });
    expect(commits).toBe(1);
    expect((yield* Effect.flip(titles.rename('eve', '   '))).cause).toEqual(
      Error('A conversation title is required'),
    );
    expect((yield* Effect.flip(titles.rename('other', 'Plan'))).cause).toEqual(
      Error('No active connection for this character'),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(SessionState, session),
        Layer.mock(CapabilitySettings, {
          agentFile: '',
          enabled: () => Effect.sync(() => enabled),
        }),
      ),
    ),
  );
});

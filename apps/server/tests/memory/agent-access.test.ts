import { test, expect, vi } from 'vitest';
import { Effect } from 'effect';
import { initialSession, SessionState } from '#/session';
import { sessionState } from '../session-fixture.ts';
import { make as makeMemoryAccess } from '../../src/memory/agent-access.ts';
import { newChat } from '../../src/chat/chat-lifecycle.ts';
import { failureText } from '../failure-text.ts';

const workingChat = (proactive = false) => ({
  ...newChat('chat', 'addon'),
  status: 'working' as const,
  agentSession: 'eve',
  characterKey: 'Realm-Name',
  proactive,
});

test('memory access refuses changes from automatic suggestions and rejects unknown sessions', async () => {
  const chat = workingChat(true);
  const update = vi.fn(() => Effect.succeed([]));
  const entry = { key: 'plan', text: 'Remember this', updatedAt: '2026-11-09' };
  const memoryAccess = Effect.runSync(
    makeMemoryAccess({
      repository: {
        read: () => Effect.succeed([{ ...entry, extension: { source: 'legacy' } }]),
        update,
      },
      capabilities: { enabled: () => Effect.succeed(true) },
      snapshot: () => Effect.succeed({ status: 'available', entries: [] }),
    }).pipe(
      Effect.provideService(
        SessionState,
        sessionState({ ...initialSession([chat]), activeTransport: 'addon' }),
      ),
    ),
  );
  await expect(
    failureText(
      memoryAccess.update('eve', 'character', { operation: 'save', key: 'k', text: 't' }),
    ),
  ).resolves.toBe(
    'Automatic suggestions cannot change settings, memory, panels, macros or map markers',
  );
  expect(update).not.toHaveBeenCalled();
  expect(await Effect.runPromise(memoryAccess.read('eve', 'character'))).toEqual([entry]);
  await expect(failureText(memoryAccess.characterKey('other'))).resolves.toBe(
    'No active connection for this character',
  );
});

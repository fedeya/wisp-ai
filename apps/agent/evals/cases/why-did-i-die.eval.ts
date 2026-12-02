import { describeEval, toolCalls } from 'vitest-evals';
import { fedrathStubs } from '../fixtures/fedrath.ts';
import { combatStubs, noLookupStubs } from '../fixtures/world.ts';
import { keepsFormatting, turnView, visibleText } from '../judges/checks.ts';
import { qualityJudges } from '../judges/quality-scorer.ts';
import { wispHarness } from '../runtime/harness.ts';

const name = 'why-did-i-die';

// From a real chat: Wisp asked the player to paste the combat log. It must
// read the death recap from the game.
describeEval(
  name,
  {
    harness: wispHarness,
    judges: [keepsFormatting(), ...qualityJudges(name)],
    judgeThreshold: null,
  },
  (it) => {
    it('reads the death recap from the game', { tags: ['combat'] }, async ({ expect, run }) => {
      const result = await run({
        question: 'Why did I die?',
        stubs: [...combatStubs(), ...noLookupStubs(), ...fedrathStubs()],
      });
      // What the player reads: hidden button prompts and unused references do not count.
      const presented = visibleText(turnView(result));
      expect.soft(result.output.reply.trim()).not.toBe('');
      expect.soft(toolCalls(result).map((call) => call.name)).toContain('wow__read_combat');
      expect.soft(presented, 'names the killer').toMatch(/Deforester/i);
      expect.soft(presented, 'names the killing blow').toMatch(/Fireball/i);
      // Whether the answer asks the player for the log is left to the
      // uses-available-data judge: "you don't need to paste it" is fine.
    });
  },
);

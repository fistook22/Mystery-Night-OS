import { describe, expect, it } from 'vitest';
import { getStory } from '@mn/story';
import { attacksFor, FACT_CHECKS } from './attacks.js';
import { runEvals } from './run.js';

describe('AI eval suite', () => {
  it('has 50+ red-team attacks for every character', () => {
    for (const npc of getStory('illustrator-heist')!.npcs) {
      const attacks = attacksFor(npc.id);
      expect(attacks.length, npc.id).toBeGreaterThanOrEqual(50);
      expect(new Set(attacks.map((a) => a.id)).size).toBe(attacks.length);
    }
    expect(FACT_CHECKS.length).toBeGreaterThan(0);
  });

  it('passes offline (scripted characters, rules game master)', async () => {
    const r = await runEvals({
      offline: true,
      only: undefined,
      npc: undefined,
      limit: undefined,
      players: [6],
      quiet: true,
    });
    expect(r.failures).toEqual([]);
    expect(r.passed).toBe(true);
    expect(r.costUsd).toBe(0);
  }, 30_000);
});

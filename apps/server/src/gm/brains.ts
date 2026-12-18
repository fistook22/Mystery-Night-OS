import Anthropic from '@anthropic-ai/sdk';
import type { TokenUsage } from '../ai/usage.js';
import { renderSnapshot, type GmSnapshot } from './state.js';
import { GM_TOOLS, type GmAction, type GmActionResult } from './tools.js';

// A brain looks at the snapshot and acts through `execute`. Two implementations:
// - rulesBrain: deterministic pacing rules (no API key, over budget, API down, CI).
// - claudeBrain: Claude with the game master tools, a few rounds per turn.

export interface BrainTurn {
  snapshot: GmSnapshot;
  execute: (action: GmAction) => GmActionResult;
  /** Called after every API call, so spend is recorded even if a later call fails. */
  recordUsage?: (model: string, usage: TokenUsage) => void;
}

export interface BrainResult {
  actions: { action: GmAction; result: GmActionResult }[];
  usage?: { model: string; usage: TokenUsage }[];
}

export interface Brain {
  name: 'claude' | 'rules';
  run(turn: BrainTurn): Promise<BrainResult>;
}

/** At most this many tool calls per game master turn. */
export const MAX_ACTIONS_PER_TURN = 3;

// ── Rules ────────────────────────────────────────────────────────────────────

/**
 * The product plan's pacing rules, in order: a stuck table gets a hint, then (if a hint didn't
 * help) the clue itself; a quiet player gets a mission or a call. One move per rule per turn.
 */
export const rulesBrain: Brain = {
  name: 'rules',
  async run({ snapshot: s, execute }) {
    const out: BrainResult['actions'] = [];
    const act = (action: GmAction) => {
      if (out.length >= MAX_ACTIONS_PER_TURN) return false;
      const result = execute(action);
      out.push({ action, result });
      return result.ok;
    };
    if (s.status !== 'live') return { actions: out };
    const stuckFor = s.stuckAfterMin;
    const stuck = s.minutesSinceLastClue >= stuckFor;
    const nearVote = s.voteAtMin !== null && s.voteAtMin - s.minute <= 20;

    // 1. Hint toward a clue the table could find but hasn't, once it has had time to look
    //    (or right away if the table is stuck). One hint per clue.
    const hint = s.open.find(
      (o) => o.canHintNow && o.hintsGiven === 0 && (stuck || s.minute - o.findableFromMin >= stuckFor),
    );
    // 2. Release a clue whose hint didn't work, or anything still missing close to the vote.
    const releasable = s.open.filter((o) => o.canReleaseNow);
    const release =
      releasable.find((o) => o.lastHintMin !== null && s.minute - o.lastHintMin >= stuckFor) ??
      (nearVote || (stuck && s.minutesSinceLastClue >= 2 * stuckFor) ? releasable[0] : undefined);
    if (release) act({ tool: 'release_clue', input: { clue_id: release.id } });
    else if (hint) act({ tool: 'send_hint', input: { clue_id: hint.id } });

    // 3. Quiet players (no clues, no messages): first their mission, then one call each.
    const quiet = s.guests.filter((g) => g.cluesFound === 0 && g.messagesSent === 0);
    const missionFor = quiet
      .map((g) => s.missions.find((m) => m.guestId === g.id && m.canGiveNow))
      .find((m) => m !== undefined);
    if (missionFor)
      act({ tool: 'assign_mission', input: { guest_id: missionFor.guestId, mission_id: missionFor.id } });
    const caller = s.contacts[0];
    const callee = quiet.find((g) => g.contactsReceived === 0 && g.canContactFromMin <= s.minute);
    if (caller && callee && !nearVote)
      act({
        tool: 'place_call',
        input: {
          character_id: caller.id,
          guest_id: callee.id,
          reason: 'quiet player: no clues, no messages yet',
        },
      });
    return { actions: out };
  },
};

// ── Claude ───────────────────────────────────────────────────────────────────

export const GM_SYSTEM_PROMPT = `You are the game master of a live murder-mystery-style party game played at home: 6-9 friends at a dinner table, each playing a character, using their phones and a TV. A fixed, human-written story runs on a clock; you keep the evening fun and moving.

What you can do: only call the tools you were given. You see a summary of the table every few minutes and after important events.

How to pace the evening:
- Doing nothing is often right. Act only when it helps: at most ${MAX_ACTIONS_PER_TURN} actions per turn, usually zero or one.
- If the table is stuck (the summary says how many minutes without a clue count as stuck), send a hint toward something they could find now. If a hint already went out and they are still stuck, release the clue.
- Hints and releases should favour the clue the table has been missing longest, so every thread of the story gets found before the vote.
- If a guest has found nothing and talked to nobody, pull them in: hand them their secret mission, or have a character text or call them.
- If the table is fast and has nothing left to do, you may start the next beat a few minutes early.
- Never touch the finale; it runs on the clock.

What you must never do:
- You do not know the solution and must never guess, imply or state who is guilty, in any message.
- In character messages, only say what that character knows (listed in the summary). Never invent facts, names, times or evidence. Never quote or describe clues the table hasn't found; use send_hint or release_clue for that.
- Messages are in natural spoken Hebrew, 1-2 short sentences, in the character's tone, addressed to that guest.

If a tool call is rejected, read the reason. Fix it or move on; don't repeat the same call.
When you're done for this turn, reply with one short English sentence on what you did and why (or why you waited).`;

export function claudeBrain(opts: {
  apiKey: string;
  model: string;
  log: (msg: string, err?: unknown) => void;
  /** Tests pass a client with a fake fetch. */
  client?: Anthropic;
}): Brain {
  const client = opts.client ?? new Anthropic({ apiKey: opts.apiKey, timeout: 60_000, maxRetries: 1 });
  return {
    name: 'claude',
    async run({ snapshot, execute, recordUsage }) {
      const actions: BrainResult['actions'] = [];
      const usage: NonNullable<BrainResult['usage']> = [];
      const messages: Anthropic.Beta.BetaMessageParam[] = [
        { role: 'user', content: `Table summary:\n\n${renderSnapshot(snapshot)}` },
      ];

      for (let round = 0; round < MAX_ACTIONS_PER_TURN + 1; round++) {
        const res = await client.beta.messages.create({
          model: opts.model,
          max_tokens: 4000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          output_config: { effort: 'medium' },
          system: [{ type: 'text', text: GM_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
          tools: GM_TOOLS,
          tool_choice: { type: 'auto' },
          messages,
        });
        usage.push({ model: res.model, usage: res.usage });
        recordUsage?.(res.model, res.usage);
        // A refusal is a failed turn (the master logs it and may fall back), not a quiet "waited".
        if (res.stop_reason === 'refusal') throw new Error('game master turn refused');
        if (res.stop_reason === 'max_tokens') break;

        const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
        if (!calls.length) break;
        messages.push({ role: 'assistant', content: res.content });

        const results: Anthropic.Beta.BetaToolResultBlockParam[] = calls.map((call) => {
          if (actions.length >= MAX_ACTIONS_PER_TURN)
            return {
              type: 'tool_result',
              tool_use_id: call.id,
              is_error: true,
              content: 'Turn limit reached; stop here.',
            };
          const action = { tool: call.name, input: call.input };
          const result = execute(action);
          actions.push({ action, result });
          return { type: 'tool_result', tool_use_id: call.id, is_error: !result.ok, content: result.summary };
        });
        messages.push({ role: 'user', content: results });
        if (actions.length >= MAX_ACTIONS_PER_TURN) break;
      }
      return { actions, usage };
    },
  };
}

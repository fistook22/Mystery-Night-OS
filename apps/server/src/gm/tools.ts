import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { GameError, type Game } from '../engine/game.js';

// The game master's only way to touch the game. Inputs are validated here (shape) and by
// the engine (story rules); every attempt, accepted or not, goes to the event log.

const Id = z.string().min(1).max(80);

export const GM_TOOL_INPUTS = {
  release_clue: z.object({ clue_id: Id }),
  send_hint: z.object({ clue_id: Id }),
  assign_mission: z.object({ guest_id: Id, mission_id: Id }),
  message_as_character: z.object({ character_id: Id, guest_id: Id, text: z.string().min(1).max(280) }),
  place_call: z.object({ character_id: Id, guest_id: Id, reason: z.string().min(1).max(200) }),
  trigger_event: z.object({ beat_id: Id }),
} as const;

export type GmToolName = keyof typeof GM_TOOL_INPUTS;
export const GM_TOOL_NAMES = Object.keys(GM_TOOL_INPUTS) as GmToolName[];

export interface GmAction {
  tool: string;
  input: unknown;
}

export interface GmActionResult {
  ok: boolean;
  /** Human-readable outcome (no clue contents, safe for the host's log). */
  summary: string;
}

// Strict tool schemas don't support length keywords; limits are in the descriptions and zod.
const str = (description: string) => ({ type: 'string' as const, description });

function tool(
  name: GmToolName,
  description: string,
  properties: Record<string, object>,
): Anthropic.Beta.BetaTool {
  return {
    name,
    description,
    strict: true,
    input_schema: {
      type: 'object',
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
  };
}

/** Tool definitions sent to Claude. Kept in a fixed order so the prompt prefix caches. */
export const GM_TOOLS: Anthropic.Beta.BetaTool[] = [
  tool(
    'send_hint',
    'Send the whole table the pre-written hint for one clue they could find now but have not. Use when the table is stuck. Only clues marked "hint now: yes" are accepted; hints have a cooldown.',
    { clue_id: str('Clue id from the "not found yet" list') },
  ),
  tool(
    'release_clue',
    'Give the table a clue directly, as if it surfaced on its own. Stronger than a hint: use only when the table is clearly stuck, a hint did not work, and the clue is marked "release: yes".',
    { clue_id: str('Clue id from the "not found yet" list') },
  ),
  tool(
    'assign_mission',
    "Hand one guest their character's secret mission early, to pull a quiet player into the game.",
    { guest_id: str('Guest id'), mission_id: str('Mission id from the missions list') },
  ),
  tool(
    'message_as_character',
    'Send one guest a short text message in the voice of a reachable character, in Hebrew. Use it to nudge them toward something to do or someone to ask. Only say things that character knows; never state or guess who is guilty, never invent facts, never quote clues they have not found.',
    {
      character_id: str('Character id from the reachable contacts list'),
      guest_id: str('Guest id'),
      text: str(
        'The message: natural spoken Hebrew, 1-2 short sentences, at most 280 characters, no markdown',
      ),
    },
  ),
  tool(
    'place_call',
    'Have a reachable character phone one guest (the character opens with its usual line, then the guest leads). Good for drawing in a quiet player.',
    {
      character_id: str('Character id from the reachable contacts list'),
      guest_id: str('Guest id'),
      reason: str('Why this call, for the log (English, one line, under 200 characters)'),
    },
  ),
  tool(
    'trigger_event',
    'Start the next story beat a few minutes early, when the table has run out of things to do. Only the beat marked "can be triggered now" is accepted. Never the finale.',
    { beat_id: str('The next beat id') },
  ),
];

/** Validate and run one game master action. Never throws; failures come back as text. */
export function executeGmAction(game: Game, sessionId: string, action: GmAction): GmActionResult {
  const minute = game.ctx(sessionId).elapsedMin;
  const log = (r: GmActionResult) => {
    game.repo.event(
      sessionId,
      'gm',
      { tool: action.tool, input: redact(action), ok: r.ok, summary: r.summary, gameMin: minute },
      game.now(),
    );
    return r;
  };

  // A slow turn may still be running when the host switches the game master off or the
  // finale starts; nothing it asks for after that goes through.
  const session = game.repo.session(sessionId);
  if (session?.gm_mode !== 'auto') return log({ ok: false, summary: 'the host turned the game master off' });
  if (session.status !== 'live')
    return log({ ok: false, summary: `the party is ${session.status}; no more moves` });

  const used = game.repo
    .events(sessionId, 'gm', 1000)
    .filter((e) => (e.payload as { ok?: boolean }).ok).length;
  const max = game.ctx(sessionId).story.gm.maxActions;
  if (used >= max) return log({ ok: false, summary: `action limit reached (${max} per party)` });

  if (!(action.tool in GM_TOOL_INPUTS)) return log({ ok: false, summary: `unknown tool "${action.tool}"` });
  const name = action.tool as GmToolName;
  const parsed = GM_TOOL_INPUTS[name].safeParse(action.input);
  if (!parsed.success)
    return log({
      ok: false,
      summary: `invalid input: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
    });

  try {
    const i = parsed.data as Record<string, string>;
    let summary: string;
    switch (name) {
      case 'release_clue':
        summary = game.gmReleaseClue(sessionId, i.clue_id!);
        break;
      case 'send_hint':
        summary = game.gmHint(sessionId, i.clue_id!);
        break;
      case 'assign_mission':
        summary = game.gmMission(sessionId, i.guest_id!, i.mission_id!);
        break;
      case 'message_as_character':
        summary = game.gmMessage(sessionId, i.character_id!, i.guest_id!, i.text!);
        break;
      case 'place_call':
        summary = game.gmCall(sessionId, i.character_id!, i.guest_id!, i.reason!);
        break;
      case 'trigger_event':
        summary = game.gmTriggerBeat(sessionId, i.beat_id!);
        break;
    }
    return log({ ok: true, summary });
  } catch (err) {
    if (err instanceof GameError) return log({ ok: false, summary: err.message });
    throw err;
  }
}

/** Message texts are private to their guest; the log keeps only their length. */
function redact(a: GmAction): unknown {
  if (a.tool !== 'message_as_character' || !a.input || typeof a.input !== 'object') return a.input;
  const { text, ...rest } = a.input as { text?: unknown };
  return { ...rest, textLength: typeof text === 'string' ? text.length : 0 };
}

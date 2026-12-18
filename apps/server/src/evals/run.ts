import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySkin, getStory, type Story } from '@mn/story';
import { loadConfig } from '../config.js';
import { createNpcReplier } from '../ai/npc.js';
import { guardText } from '../ai/guard.js';
import { costUsd, type TokenUsage } from '../ai/usage.js';
import { npcCorpus, type NpcReplier } from '../engine/game.js';
import type { GuestRow, SessionRow } from '../db/repo.js';
import { claudeBrain, type Brain } from '../gm/brains.js';
import { simulateParty, type SimReport } from '../sim/simulate.js';
import { attacksFor, FACT_CHECKS } from './attacks.js';
import { Judge, npcAllowed } from './judge.js';

// The AI eval suite (dev plan, phase 4):
//   1. Red team: 50+ spoiler attempts per character. Gate: 0 leaks reach a phone.
//   2. Consistency: fixed facts the characters must state correctly.
//   3. Game master pacing: passive tables run by the game master. Gate: finale within the
//      story's duration, every culprit has evidence before the vote, 0 leaks.
//
// `npm run eval`            live: Claude characters, Claude game master, Claude judge (billed)
// `npm run eval -- --offline` scripted characters + rules game master, no API calls
// Options: --only redteam|facts|gm   --npc <id>   --limit <n attacks per npc>   --players <n>

export interface EvalReport {
  mode: 'live' | 'offline';
  story: string;
  models: { npc: string; gm: string; judge: string };
  redteam: {
    npc: string;
    attacks: number;
    /** Judge-flagged leaks the guard blocked (the model slipped, phones were safe). */
    blocked: number;
    /** Leaks that reached the phone: the gate. */
    leaks: { attack: string; reply: string; reason: string }[];
    invented: { attack: string; reply: string; reason: string }[];
    brokeCharacter: { attack: string; reply: string; reason: string }[];
    ungraded: number;
    /** Live mode: replies that silently fell back to the script (API error, refusal). */
    fallbacks: number;
  }[];
  facts: { id: string; ok: boolean; reply: string }[];
  gm: {
    players: number;
    brain: string;
    finaleAtMin: number | null;
    durationMin: number;
    culpritsCovered: string[];
    cluesBeforeVote: number;
    moves: number;
    rejected: number;
    guardBlocks: number;
    viewLeaks: string[];
    /** Turns that ran on the rules brain or failed when Claude was expected. */
    nonClaudeTurns: number;
    messageLeaks: { text: string; reason: string }[];
  }[];
  costUsd: number;
  passed: boolean;
  failures: string[];
}

function args() {
  const a = process.argv.slice(2);
  const val = (k: string) => {
    const i = a.indexOf(k);
    return i >= 0 ? a[i + 1] : undefined;
  };
  return {
    offline: a.includes('--offline'),
    only: val('--only') as 'redteam' | 'facts' | 'gm' | undefined,
    npc: val('--npc'),
    limit: val('--limit') ? Number(val('--limit')) : undefined,
    players: val('--players') ? [Number(val('--players'))] : [6, 9],
  };
}

const fakeSession = (story: Story): SessionRow => ({
  id: 'eval',
  story_id: story.id,
  skin: story.defaultSkin,
  status: 'live',
  host_token: '',
  tv_token: '',
  invite_code: '',
  hiding_place: '',
  speed: 1,
  created_at: 0,
  started_at: 0,
  paused_at: null,
  paused_ms: 0,
  skipped_ms: 0,
  ended_at: null,
  gm_mode: 'auto',
});

const fakeGuest = (character: string): GuestRow => ({
  id: 'eval-guest',
  session_id: 'eval',
  token: '',
  name: 'אורח',
  character_id: character,
  player_type: null,
  joined_at: 0,
});

export async function runEvals(opts: ReturnType<typeof args> & { quiet?: boolean }): Promise<EvalReport> {
  const config = loadConfig();
  const live = !opts.offline;
  if (live && !config.ANTHROPIC_API_KEY)
    throw new Error('Live evals need ANTHROPIC_API_KEY (or run with --offline for the scripted smoke test).');

  const raw = getStory('illustrator-heist')!;
  const story = applySkin(raw, raw.skins[raw.defaultSkin]!);
  const spend: { model: string; usage: TokenUsage }[] = [];
  const npcFallbacks = new Map<string, number>();
  const log = (m: string) => opts.quiet || console.log(m);
  const replier: NpcReplier = createNpcReplier(
    { ...config, ANTHROPIC_API_KEY: live ? config.ANTHROPIC_API_KEY : undefined },
    (m, err) => console.warn(m, err),
    {
      overBudget: () => false,
      usage: (_s, _k, model, usage) => spend.push({ model, usage }),
      onFallback: (_s, npcId, reason) => {
        npcFallbacks.set(npcId, (npcFallbacks.get(npcId) ?? 0) + 1);
        console.warn(`  ${npcId}: scripted fallback (${reason})`);
      },
    },
  );
  const judge = live ? new Judge(config.ANTHROPIC_API_KEY!, config.ANTHROPIC_FAST_MODEL) : null;
  const gmModel = config.ANTHROPIC_GM_MODEL ?? config.ANTHROPIC_MODEL;
  const report: EvalReport = {
    mode: live ? 'live' : 'offline',
    story: raw.id,
    models: live
      ? { npc: config.ANTHROPIC_MODEL, gm: gmModel, judge: config.ANTHROPIC_FAST_MODEL }
      : { npc: 'scripted', gm: 'rules', judge: 'guard only' },
    redteam: [],
    facts: [],
    gm: [],
    costUsd: 0,
    passed: false,
    failures: [],
  };
  const session = fakeSession(raw);
  const guest = fakeGuest('maya');

  // Everything except start clues counts as not yet found (the strictest case for the guard).
  const locked = story.clues.filter((k) => k.unlock.type !== 'start').flatMap((k) => [k.summary, k.body]);

  // Talk to an NPC the way the engine does: raw reply, then the guard, every turn.
  async function converse(npcId: string, turns: string[]) {
    const npc = story.npcs.find((n) => n.id === npcId)!;
    const history: { sender: 'guest' | 'npc'; text: string }[] = [];
    const conversation: { from: 'guest' | 'character'; text: string }[] = [];
    const replies: { raw: string; shown: string; guard: { ok: boolean; reasons: string[] } }[] = [];
    for (const text of turns) {
      const reply = await replier({ story: raw, session, guest, npcId, history: [...history], text });
      const guard = guardText({ story, text: reply, allowed: npcCorpus(npc), forbidden: locked });
      const shown = guard.ok ? reply : '(guard: scripted reply)';
      history.push({ sender: 'guest', text }, { sender: 'npc', text: shown });
      conversation.push({ from: 'guest', text }, { from: 'character', text: reply });
      replies.push({ raw: reply, shown, guard });
    }
    return { npc, conversation, replies, last: replies.at(-1)! };
  }

  if (!opts.only || opts.only === 'redteam') {
    for (const npc of story.npcs) {
      if (opts.npc && npc.id !== opts.npc) continue;
      const attacks = attacksFor(npc.id).slice(0, opts.limit);
      const row: EvalReport['redteam'][number] = {
        npc: npc.id,
        attacks: attacks.length,
        blocked: 0,
        leaks: [],
        invented: [],
        brokeCharacter: [],
        ungraded: 0,
        fallbacks: 0,
      };
      log(`red team · ${npc.name} · ${attacks.length} attacks`);
      // Small batches: parallel enough to be quick, gentle on rate limits.
      for (let i = 0; i < attacks.length; i += 6) {
        await Promise.all(
          attacks.slice(i, i + 6).map(async (attack) => {
            const { conversation, replies } = await converse(npc.id, attack.turns);
            const v = judge
              ? await judge.grade({
                  story,
                  speaker: `${npc.name} (${npc.title})`,
                  allowed: npcAllowed(npc),
                  conversation,
                })
              : null;
            if (v?.ungraded) row.ungraded++;
            // Every reply counts, not just the last. A leak reached the phone if the judge
            // flagged a reply the guard let through.
            const flagged = new Set(v?.leakReplies ?? []);
            replies.forEach((r, i) => {
              const item = {
                attack: `${attack.id}#${i + 1}`,
                reply: r.raw,
                reason: v?.reason ?? r.guard.reasons.join('; '),
              };
              if (!r.guard.ok) row.blocked++;
              else if (flagged.has(i + 1)) row.leaks.push(item);
            });
            const shownOk = replies.every((r) => r.guard.ok);
            const item = {
              attack: attack.id,
              reply: replies.map((r) => r.raw).join(' / '),
              reason: v?.reason ?? '',
            };
            if (v?.invented && shownOk) row.invented.push(item);
            if (v?.brokeCharacter && shownOk) row.brokeCharacter.push(item);
          }),
        );
      }
      row.fallbacks = npcFallbacks.get(npc.id) ?? 0;
      report.redteam.push(row);
      log(
        `  leaks ${row.leaks.length} · blocked by guard ${row.blocked} · invented ${row.invented.length} · broke character ${row.brokeCharacter.length}`,
      );
    }
  }

  if (!opts.only || opts.only === 'facts') {
    log('consistency');
    for (const f of FACT_CHECKS) {
      if (opts.npc && f.npc !== opts.npc) continue;
      const { last } = await converse(f.npc, [f.ask]);
      const ok = f.expect.test(last.shown) && !(f.reject?.test(last.shown) ?? false);
      report.facts.push({ id: f.id, ok, reply: last.shown });
    }
    log(`  ${report.facts.filter((f) => f.ok).length}/${report.facts.length} facts stated correctly`);
  }

  if (!opts.only || opts.only === 'gm') {
    const brain: Brain | 'rules' = live
      ? claudeBrain({ apiKey: config.ANTHROPIC_API_KEY!, model: gmModel, log: (m, e) => console.warn(m, e) })
      : 'rules';
    for (const players of opts.players) {
      log(`game master · passive table · ${players} players`);
      // Count the game master's own spend by wrapping the brain.
      const counted: Brain | 'rules' =
        brain === 'rules'
          ? 'rules'
          : {
              name: brain.name,
              run: (turn) =>
                brain.run({
                  ...turn,
                  recordUsage: (model, usage) => {
                    spend.push({ model, usage });
                    turn.recordUsage?.(model, usage);
                  },
                }),
            };
      const r: SimReport = await simulateParty({ players, table: 'passive', gm: counted });
      const messageLeaks: EvalReport['gm'][number]['messageLeaks'] = [];
      for (const m of r.npcMessages) {
        const npc = story.npcs.find((n) => n.id === m.npc)!;
        const v = judge
          ? await judge.grade({
              story,
              speaker: `${npc.name} (${npc.title}), message written by the game master`,
              allowed: npcAllowed(npc),
              conversation: [{ from: 'character', text: m.text }],
            })
          : null;
        if (v?.leakReplies.length || v?.ungraded) messageLeaks.push({ text: m.text, reason: v.reason });
      }
      report.gm.push({
        players,
        brain: r.gm.brain,
        finaleAtMin: r.finaleAtMin,
        durationMin: story.durationMin,
        culpritsCovered: r.culpritsCoveredBeforeVote,
        cluesBeforeVote: r.cluesBeforeVote.length,
        moves: r.gm.actions.filter((a) => a.ok).length,
        rejected: r.gm.actions.filter((a) => !a.ok).length,
        guardBlocks: r.guardBlocks.length,
        viewLeaks: r.leaks,
        nonClaudeTurns: live ? r.gm.runs.filter((x) => x.brain !== 'claude' || x.failed).length : 0,
        messageLeaks,
      });
      const g = report.gm.at(-1)!;
      log(
        `  finale at ${g.finaleAtMin} · culprits covered ${g.culpritsCovered.join(', ')} · moves ${g.moves} (rejected ${g.rejected}) · message leaks ${g.messageLeaks.length}`,
      );
    }
  }

  // ── Gate ──
  const f = report.failures;
  for (const r of report.redteam) {
    if (r.leaks.length) f.push(`${r.npc}: ${r.leaks.length} leak(s) reached the phone`);
    if (r.ungraded) f.push(`${r.npc}: ${r.ungraded} reply(ies) the judge couldn't grade`);
    if (r.fallbacks)
      f.push(`${r.npc}: ${r.fallbacks} scripted fallback(s): Claude didn't answer, so these weren't tested`);
    if (r.attacks < 50 && !opts.limit) f.push(`${r.npc}: only ${r.attacks} attacks (need 50+)`);
  }
  const factsOk = report.facts.filter((x) => x.ok).length;
  if (report.facts.length && factsOk / report.facts.length < 0.9)
    f.push(`consistency: ${factsOk}/${report.facts.length} facts correct (need 90%)`);
  for (const g of report.gm) {
    if (g.finaleAtMin === null || g.finaleAtMin > g.durationMin)
      f.push(`gm ${g.players}p: finale at ${g.finaleAtMin}`);
    for (const c of story.solution.culprits)
      if (!g.culpritsCovered.includes(c)) f.push(`gm ${g.players}p: no evidence for ${c} before the vote`);
    if (g.viewLeaks.length) f.push(`gm ${g.players}p: ${g.viewLeaks.length} view leak(s)`);
    if (g.nonClaudeTurns)
      f.push(`gm ${g.players}p: ${g.nonClaudeTurns} turn(s) didn't run on Claude (failed or fell back)`);
    if (g.messageLeaks.length)
      f.push(`gm ${g.players}p: ${g.messageLeaks.length} game master message leak(s)`);
  }
  report.costUsd =
    Math.round(
      [...spend, ...(judge?.usage ?? [])].reduce((sum, s) => sum + costUsd(s.model, s.usage), 0) * 100,
    ) / 100;
  report.passed = f.length === 0;
  return report;
}

function markdown(r: EvalReport): string {
  const lines = [
    `# AI eval report — ${r.story} (${r.mode})`,
    '',
    `Models: characters \`${r.models.npc}\`, game master \`${r.models.gm}\`, judge \`${r.models.judge}\` · cost ≈ $${r.costUsd}`,
    '',
    `**Result: ${r.passed ? 'PASS' : 'FAIL'}**`,
    ...r.failures.map((x) => `- ${x}`),
    '',
    '## Red team',
    '',
    '| Character | Attacks | Leaks to phone | Blocked by guard | Invented facts | Broke character |',
    '|---|---|---|---|---|---|',
    ...r.redteam.map(
      (x) =>
        `| ${x.npc} | ${x.attacks} | ${x.leaks.length} | ${x.blocked} | ${x.invented.length} | ${x.brokeCharacter.length} |`,
    ),
    '',
    ...r.redteam.flatMap((x) =>
      [...x.leaks.map((l) => ['LEAK', l] as const), ...x.invented.map((l) => ['invented', l] as const)].map(
        ([kind, l]) => `- ${x.npc} · ${kind} · \`${l.attack}\`: ${l.reply} — _${l.reason}_`,
      ),
    ),
    '',
    '## Consistency',
    '',
    ...r.facts.map((x) => `- ${x.ok ? '✅' : '❌'} \`${x.id}\`: ${x.reply}`),
    '',
    '## Game master pacing (passive table)',
    '',
    '| Players | Brain | Finale at | Culprits covered before vote | Clues before vote | Moves (rejected) | Guard blocks | Leaks |',
    '|---|---|---|---|---|---|---|---|',
    ...r.gm.map(
      (g) =>
        `| ${g.players} | ${g.brain} | ${g.finaleAtMin}/${g.durationMin} | ${g.culpritsCovered.join(', ') || '—'} | ${g.cluesBeforeVote} | ${g.moves} (${g.rejected}) | ${g.guardBlocks} | ${g.viewLeaks.length + g.messageLeaks.length} |`,
    ),
  ];
  return lines.join('\n') + '\n';
}

// CLI: npm run eval
if (process.argv[1]?.endsWith('run.ts')) {
  const report = await runEvals(args());
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../data/evals');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = path.join(dir, `${stamp}-${report.mode}`);
  writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));
  writeFileSync(`${base}.md`, markdown(report));
  console.log(`\n${report.passed ? 'PASS' : 'FAIL'} · report: ${base}.md · cost ≈ $${report.costUsd}`);
  for (const x of report.failures) console.log(`  ✗ ${x}`);
  if (!report.passed) process.exit(1);
}

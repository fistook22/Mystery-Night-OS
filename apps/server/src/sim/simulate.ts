import type { FastifyInstance } from 'fastify';
import type { GuestView, HostView, TvView } from '@mn/shared';
import { getStory } from '@mn/story';
import { buildApp } from '../app.js';
import type { Brain } from '../gm/brains.js';
import { loadConfig } from '../config.js';
import { Game } from '../engine/game.js';
import { guestView } from '../engine/views.js';

// Plays a whole party through the real HTTP API with bots and a fake clock.
// Used by the end-to-end test and by `npm run sim`.

const NAMES = ['דנה', 'אבי', 'מיכל', 'יואב', 'נועם', 'שני', 'רון', 'טל', 'עדי'];

export interface SimReport {
  players: number;
  cast: string[];
  cluesFound: number;
  cluesTotal: number;
  finaleReached: boolean;
  culpritsNamedBy: number;
  log: string[];
  leaks: string[];
  notifications: string[];
  /** Game master turns and moves (empty when the game master is off). */
  gm: {
    brain: string;
    actions: { minute: number; tool: string; ok: boolean; summary: string }[];
    /** Which brain actually ran each turn, and whether it failed. */
    runs: { brain: string; failed: boolean }[];
  };
  /** AI output the spoiler guard blocked. */
  guardBlocks: string[];
  /** Whole-table clues found before the vote opened. */
  cluesBeforeVote: string[];
  /** Culprits with at least one clue pointing at them before the vote opened. */
  culpritsCoveredBeforeVote: string[];
  finaleAtMin: number | null;
  /** Every message characters sent to guests (in a passive table, all come from the game master). */
  npcMessages: { guest: string; npc: string; text: string }[];
}

export interface SimOptions {
  players?: number;
  verbose?: boolean;
  /**
   * 'active': bots scrub the stream, use the tools, scan QR codes and question characters.
   * 'passive': bots only join and vote; everything they learn must come from the story clock
   * and the game master (the pacing test).
   */
  table?: 'active' | 'passive';
  /** 'off' (default), 'rules', or a game master brain (e.g. Claude, for live evals). */
  gm?: 'off' | 'rules' | Brain;
}

export async function simulateParty(opts: SimOptions = {}): Promise<SimReport> {
  const players = opts.players ?? 7;
  const table = opts.table ?? 'active';
  const gmOpt = opts.gm ?? 'off';
  let clock = Date.UTC(2026, 9, 14, 18, 0);
  const now = () => clock;
  const { app, game, gm } = await buildApp(
    loadConfig({ NODE_ENV: 'test', GM: gmOpt === 'off' ? 'off' : 'on', ANTHROPIC_API_KEY: '' }),
    { now, noTicker: true, gmBrain: typeof gmOpt === 'object' ? gmOpt : null },
  );
  const log: string[] = [];
  const leaks: string[] = [];
  const say = (m: string) => {
    log.push(m);
    if (opts.verbose) console.log(m);
  };

  try {
    const call = callFor(app);
    const created = await call<{ hostToken: string; links: { invite: string } }>(
      'POST',
      '/api/sessions',
      undefined,
      { hidingPlace: 'בתוך קופסת הדגנים' },
    );
    const host = created.hostToken;
    const code = created.links.invite.split('/').pop()!;
    const hv0 = await call<HostView>('GET', '/api/view', host);
    const sessionId = hv0.session.id;
    const tv = hv0.links.tv.split('/').pop()!;

    const types = ['talker', 'detective', 'schemer', 'chill'] as const;
    const guests: { name: string; token: string; character: string }[] = [];
    for (let i = 0; i < players; i++) {
      const { token } = await call<{ token: string }>('POST', `/api/join/${code}`, undefined, {
        name: NAMES[i],
        playerType: types[i % 4],
      });
      const v = await call<GuestView>('GET', '/api/view', token);
      guests.push({ name: NAMES[i]!, token, character: v.me.character.characterId });
      say(`${NAMES[i]} joined as ${v.me.character.name}`);
    }

    await call('POST', '/api/host/start', host);
    const story = getStory('illustrator-heist')!;
    let cluesBeforeVote = null as string[] | null;
    // Advance the game clock (not the wall clock) in 30-second steps; the game master gets
    // its turns on the same clock.
    const advance = async (toMin: number) => {
      while (game.elapsedMin(game.repo.session(sessionId)!) < toMin) {
        clock += 30_000;
        game.tick(sessionId);
        if (gm?.due(sessionId)) {
          const r = await gm.run(sessionId);
          for (const a of r?.actions ?? [])
            say(`  [gm ${r!.brain}] ${a.action.tool}: ${a.result.ok ? '✓' : '✗'} ${a.result.summary}`);
        }
        const c = game.ctx(sessionId);
        if (!cluesBeforeVote && Game.voteOpen(c))
          cluesBeforeVote = story.clues
            .filter((k) => k.audience === 'all' && c.clues.has(k.id))
            .map((k) => k.id);
      }
      checkLeaks(game, sessionId, guests, leaks);
    };
    const by = (character: string) => guests.find((g) => g.character === character) ?? guests[0]!;

    if (table === 'passive') {
      await advance(126);
      // Each bot names the (up to two) characters the table's evidence points at most.
      const c = game.ctx(sessionId);
      const score = new Map<string, number>();
      for (const k of story.clues)
        if (c.clues.has(k.id) && k.audience === 'all')
          for (const p of k.pointsTo) score.set(p, (score.get(p) ?? 0) + 1 / k.pointsTo.length);
      const top = [...score.entries()]
        .filter(([id]) => guests.some((g) => g.character === id))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([id]) => id);
      say(`min 126: evidence points most at ${top.join(', ')}`);
      if (top.length)
        for (const g of guests) await call('POST', '/api/guest/accuse', g.token, { suspects: top });
    } else {
      await advance(41);
      const g1 = await call<GuestView>('GET', '/api/view', guests[1]!.token);
      const cert = /#(\d{8})/.exec(g1.evidence.find((e) => e.id === 'fake_photo')?.body ?? '')?.[1];
      say(`min 41: fake discovered, cert number read from evidence: ${cert}`);
      const miss = await call<{ clue: string | null }>('POST', '/api/guest/tool', guests[2]!.token, {
        tool: 'slabcert',
        value: '11112222',
      });
      const hit = await call<{ clue: string | null }>('POST', '/api/guest/tool', guests[1]!.token, {
        tool: 'slabcert',
        value: cert ?? '',
      });
      say(`cert lookup: wrong number → ${miss.clue}, right number → ${hit.clue}`);

      await advance(47);
      const avner = await call<{ reply: string }>('POST', '/api/guest/npc', by('maya').token, {
        npc: 'avner',
        text: 'מי זה היה? תאר לי את הבחור',
      });
      say(`Avner: ${avner.reply}`);
      const dafna = await call<{ reply: string }>('POST', '/api/guest/npc', by('rotem').token, {
        npc: 'dafna',
        text: 'מתי העלו את הביטוח?',
      });
      say(`Dafna: ${dafna.reply}`);

      await advance(60);
      const hint = await call<{ result: string | null }>('POST', '/api/host/hint', host);
      say(`host hint: ${hint.result}`);
      const qr = await call<{ clues: string[] }>('POST', '/api/guest/qr', guests[3]!.token, {
        code: 'noa-2010',
      });
      say(`QR NOA-2010 → ${qr.clues.join(', ')}`);

      await advance(80);
      await call('POST', '/api/host/pause', host);
      clock += 20 * 60_000; // dinner break: the game clock must not move
      await call('POST', '/api/host/resume', host);
      const hv = await call<HostView>('GET', '/api/view', host);
      say(`after a 20-minute pause the game clock reads ${hv.session.elapsedMin} min`);

      await advance(126);
      for (const [i, g] of guests.entries()) {
        const suspects = i % 3 === 0 ? ['eitan', 'gal'] : i % 3 === 1 ? ['eitan'] : ['rotem'];
        await call('POST', '/api/guest/accuse', g.token, {
          suspects: suspects.filter((s) => guests.some((x) => x.character === s)),
        });
      }
    }
    await advance(150);

    const final = await call<GuestView>('GET', '/api/view', guests[0]!.token);
    const tvView = await call<TvView>('GET', '/api/view', tv);
    const hostFinal = await call<HostView>('GET', '/api/view', host);
    say(`TV scene: ${tvView.scene.scene}; riddle: ${final.finale?.riddle}`);
    const before = cluesBeforeVote ?? [];
    const finaleBeat = game
      .ctx(sessionId)
      .unlocks.find((u) => u.kind === 'beat' && story.beats.find((b) => b.id === u.item_id)?.finale);
    return {
      players,
      cast: guests.map((g) => g.character),
      cluesFound: hostFinal.progress.found,
      cluesTotal: hostFinal.progress.total,
      finaleReached: !!final.finale && tvView.scene.scene === 'finale',
      culpritsNamedBy: final.finale?.results.filter((r) => r.correct === r.of).length ?? 0,
      log,
      leaks,
      notifications: final.notifications.map((n) => n.text),
      gm: {
        brain: gmOpt === 'off' ? 'off' : typeof gmOpt === 'object' ? gmOpt.name : 'rules',
        actions: game.repo.events(sessionId, 'gm', 1000).map((e) => {
          const p = e.payload as { gameMin: number; tool: string; ok: boolean; summary: string };
          return { minute: Math.floor(p.gameMin), tool: p.tool, ok: p.ok, summary: p.summary };
        }),
        runs: game.repo.events(sessionId, 'gm_run', 1000).map((e) => {
          const p = e.payload as { brain: string; failed?: boolean };
          return { brain: p.brain, failed: !!p.failed };
        }),
      },
      guardBlocks: game.repo.events(sessionId, 'guard_block', 1000).map((e) => JSON.stringify(e.payload)),
      cluesBeforeVote: before,
      culpritsCoveredBeforeVote: story.solution.culprits.filter((id) =>
        story.clues.some((k) => before.includes(k.id) && k.pointsTo.includes(id)),
      ),
      finaleAtMin: finaleBeat ? Math.floor(finaleBeat.game_min) : null,
      npcMessages: guests.flatMap((g) => {
        const a = game.repo.resolveToken(g.token);
        if (a?.role !== 'guest') return [];
        return game.repo
          .messages(sessionId, a.guest.id)
          .filter((m) => m.sender === 'npc')
          .map((m) => ({ guest: g.character, npc: m.npc_id, text: m.text }));
      }),
    };
  } finally {
    await app.close();
  }
}

function callFor(app: FastifyInstance) {
  return async <T = unknown>(
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    token?: string,
    body?: unknown,
  ): Promise<T> => {
    const res = await app.inject({
      method,
      url,
      payload: body as object | undefined,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    if (res.statusCode >= 400) throw new Error(`${method} ${url} → ${res.statusCode}: ${res.body}`);
    return res.json() as T;
  };
}

/** Before the finale, no guest may see the solution or another player's secret. */
function checkLeaks(
  game: Game,
  sessionId: string,
  guests: { token: string; character: string }[],
  leaks: string[],
): void {
  const c = game.ctx(sessionId);
  if (c.session.status === 'finale' || c.session.status === 'ended') return;
  for (const g of guests) {
    const a = game.repo.resolveToken(g.token);
    if (a?.role !== 'guest') continue;
    // Rendered through the same function the API uses.
    const text = JSON.stringify(guestView(game, a.guest));
    if (text.includes(c.story.solution.explanation.slice(0, 40)))
      leaks.push(`solution visible to ${g.character}`);
    for (const ch of c.story.characters) {
      if (ch.id !== g.character && text.includes(ch.secret.slice(0, 30)))
        leaks.push(`${ch.id}'s secret visible to ${g.character}`);
    }
  }
}

// CLI: npm run sim -- [players] [active|passive] [off|rules]
if (process.argv[1]?.endsWith('simulate.ts')) {
  const players = Number(process.argv[2] ?? 7);
  const table = process.argv[3] === 'passive' ? 'passive' : 'active';
  const gmArg =
    process.argv[4] === 'rules'
      ? 'rules'
      : process.argv[4] === 'off'
        ? 'off'
        : table === 'passive'
          ? 'rules'
          : 'off';
  const r = await simulateParty({ players, table, gm: gmArg, verbose: true });
  console.log(
    `\n${r.players} players · ${table} table · gm ${r.gm.brain} (${r.gm.actions.filter((a) => a.ok).length} moves) · clues ${r.cluesFound}/${r.cluesTotal} · finale ${r.finaleReached ? `yes (min ${r.finaleAtMin})` : 'NO'} · solved by ${r.culpritsNamedBy} · leaks ${r.leaks.length}`,
  );
  if (!r.finaleReached || r.leaks.length) process.exit(1);
}

import { applySkin, type UnlockRule } from '@mn/story';
import { Game } from '../engine/game.js';

// What the game master sees: a compact, spoiler-free summary of the table. It never gets the
// solution, players' secrets, clue contents, who a clue points to, or mission texts. It can't
// leak what it was never given.

export interface GmSnapshot {
  sessionId: string;
  minute: number;
  durationMin: number;
  status: string;
  nextBeat: { id: string; label: string; atMin: number; canTrigger: boolean } | null;
  /** Minute the accusation vote opens (null if it already has). */
  voteAtMin: number | null;
  beatsFired: string[];
  minutesSinceLastClue: number;
  stuckAfterMin: number;
  lastHintMin: number | null;
  hintReadyAtMin: number;
  guests: {
    id: string;
    name: string;
    character: string;
    role: string;
    cluesFound: number;
    messagesSent: number;
    lastContactMin: number | null;
    canContactFromMin: number;
    contactsReceived: number;
  }[];
  found: { id: string; title: string; minute: number; foundBy: string | null }[];
  open: {
    id: string;
    title: string;
    howFound: string;
    canHintNow: boolean;
    hintsGiven: number;
    lastHintMin: number | null;
    /** Minute from which the table could look for it (hints make sense). */
    findableFromMin: number;
    releasableFromMin: number | null;
    canReleaseNow: boolean;
  }[];
  contacts: { id: string; name: string; title: string; tone: string; knows: string[] }[];
  missions: { id: string; guestId: string; guestName: string; fromMin: number; canGiveNow: boolean }[];
  votes: { cast: number; of: number; open: boolean };
  actionsUsed: number;
  maxActions: number;
  recent: string[];
}

function howFound(r: UnlockRule, story: { npcs: { id: string; name: string }[] }): string {
  switch (r.type) {
    case 'qr':
      return 'a QR sticker hidden in the house';
    case 'answer':
      return `entering the right value in the "${r.tool}" tool`;
    case 'npc':
      return `asking ${story.npcs.find((n) => n.id === r.npc)?.name ?? r.npc} the right question`;
    case 'after':
      return `appears ${r.delayMin} min after clue "${r.clue}"`;
    case 'time':
      return `appears at minute ${r.atMin}`;
    case 'manual':
      return 'released by a story beat';
    default:
      return 'available from the start';
  }
}

export function gmSnapshot(game: Game, sessionId: string): GmSnapshot {
  const c = game.ctx(sessionId);
  const skin = c.story.skins[c.session.skin] ?? {};
  const story = applySkin(c.story, skin);
  const minute = c.elapsedMin;
  const guests = game.repo.guests(sessionId);
  const accusations = game.repo.accusations(sessionId);
  const gm = story.gm;

  const clueUnlocks = c.unlocks.filter((u) => u.kind === 'clue' && u.source !== 'start');
  const lastClueMin = clueUnlocks.reduce((m, u) => Math.max(m, u.game_min), 0);
  const lastHint = game.lastEventMin(sessionId, 'hint');
  const next = story.beats.find((b) => !c.beats.has(b.id)) ?? null;
  const contacts = Game.openContacts(c);
  const gmEvents = game.repo.events(sessionId, 'gm', 500);
  const hintEvents = game.repo
    .events(sessionId, 'hint', 500)
    .map((e) => e.payload as { clue: string; gameMin?: number });
  const contactEvents = game.repo
    .events(sessionId, 'gm_contact', 500)
    .map((e) => (e.payload as { guest: string }).guest);
  const voteBeat = story.beats.find((b) => b.openVote && !c.beats.has(b.id));

  const recent = game.repo
    .events(sessionId, undefined, 40)
    .filter((e) => ['beat', 'hint', 'gm', 'notify'].includes(e.type))
    .slice(-12)
    .map((e) => {
      const p = e.payload as Record<string, unknown>;
      if (e.type === 'gm') return `game master: ${String(p.summary ?? p.error ?? p.tool)}`;
      if (e.type === 'beat') return `beat ${String(p.beat)}`;
      if (e.type === 'hint') return `hint toward ${String(p.clue)} (by ${String(p.by ?? 'host')})`;
      return `phones: ${String(p.text)}`;
    });

  return {
    sessionId,
    minute: Math.floor(minute),
    durationMin: story.durationMin,
    status: c.session.status,
    nextBeat: next
      ? {
          id: next.id,
          label: next.label,
          atMin: next.atMin,
          canTrigger: !next.finale && next.atMin - minute <= gm.pullBeatMaxMin,
        }
      : null,
    voteAtMin: voteBeat?.atMin ?? null,
    beatsFired: c.firedBeats.map((b) => `${b.atMin}′ ${b.label}`),
    minutesSinceLastClue: Math.floor(minute - lastClueMin),
    stuckAfterMin: gm.stuckAfterMin,
    lastHintMin: Number.isFinite(lastHint) ? Math.floor(lastHint) : null,
    hintReadyAtMin: Number.isFinite(lastHint) ? Math.ceil(lastHint + gm.hintCooldownMin) : 0,
    guests: guests.map((g) => {
      const ch = story.characters.find((x) => x.id === g.character_id);
      const last = game.lastEventMin(sessionId, 'gm_contact', (p) => p.guest === g.id);
      return {
        id: g.id,
        name: g.name,
        character: ch?.name ?? g.character_id,
        role: ch?.role ?? '',
        cluesFound: c.unlocks.filter((u) => u.kind === 'clue' && u.guest_id === g.id).length,
        messagesSent: game.repo.messages(sessionId, g.id).filter((m) => m.sender === 'guest').length,
        lastContactMin: Number.isFinite(last) ? Math.floor(last) : null,
        canContactFromMin: Number.isFinite(last) ? Math.ceil(last + gm.messageCooldownMin) : 0,
        contactsReceived: contactEvents.filter((x) => x === g.id).length,
      };
    }),
    found: story.clues
      .filter((k) => c.clues.has(k.id) && k.audience === 'all')
      .map((k) => {
        const u = c.unlocks.find((x) => x.kind === 'clue' && x.item_id === k.id)!;
        return {
          id: k.id,
          title: k.title,
          minute: Math.floor(u.game_min),
          foundBy: guests.find((g) => g.id === u.guest_id)?.name ?? null,
        };
      }),
    open: story.clues
      .filter(
        (k) => !c.clues.has(k.id) && k.audience === 'all' && (k.hint || k.gmReleaseFromMin !== undefined),
      )
      .map((k) => ({
        id: k.id,
        title: k.title,
        howFound: howFound(k.unlock, story),
        canHintNow:
          !!k.hint &&
          Game.findable(c, k) &&
          minute >= (Number.isFinite(lastHint) ? lastHint + gm.hintCooldownMin : 0),
        hintsGiven: hintEvents.filter((h) => h.clue === k.id).length,
        lastHintMin: (() => {
          const m = hintEvents
            .filter((h) => h.clue === k.id && typeof h.gameMin === 'number')
            .map((h) => h.gameMin!);
          return m.length ? Math.floor(Math.max(...m)) : null;
        })(),
        findableFromMin: k.hintFromMin,
        releasableFromMin: k.gmReleaseFromMin ?? null,
        canReleaseNow:
          k.gmReleaseFromMin !== undefined &&
          minute >= k.gmReleaseFromMin &&
          (k.unlock.type !== 'after' || c.clues.has(k.unlock.clue)),
      })),
    contacts: story.npcs
      .filter((n) => contacts.has(n.id))
      .map((n) => ({ id: n.id, name: n.name, title: n.title, tone: n.tone, knows: n.knows })),
    missions: story.missions.flatMap((m) => {
      const g = guests.find((x) => x.character_id === m.character);
      if (!g || m.gmFromMin === undefined || Game.missionVisible(c, m)) return [];
      return [
        {
          id: m.id,
          guestId: g.id,
          guestName: g.name,
          fromMin: m.gmFromMin,
          canGiveNow: minute >= m.gmFromMin,
        },
      ];
    }),
    votes: { cast: accusations.length, of: guests.length, open: Game.voteOpen(c) },
    actionsUsed: gmEvents.filter((e) => (e.payload as { ok?: boolean }).ok).length,
    maxActions: gm.maxActions,
    recent,
  };
}

/** Guest names are typed by players: keep them to one short plain line in the prompt. */
const plain = (t: string) => t.replace(/[\p{C}\n\r]+/gu, ' ').slice(0, 40);

/** The snapshot as compact text for the model. */
export function renderSnapshot(s: GmSnapshot): string {
  const lines: string[] = [];
  lines.push(`Game minute ${s.minute} of ${s.durationMin} (status: ${s.status}).`);
  lines.push(
    s.nextBeat
      ? `Next story beat: "${s.nextBeat.label}" (${s.nextBeat.id}) at minute ${s.nextBeat.atMin}${s.nextBeat.canTrigger ? ' — can be triggered now' : ''}.`
      : 'No story beats left.',
  );
  if (s.voteAtMin !== null)
    lines.push(
      `The accusation vote opens at minute ${s.voteAtMin}; every thread of the story should be found by then.`,
    );
  lines.push(`Beats so far: ${s.beatsFired.join(' · ') || 'none'}.`);
  lines.push(
    `Minutes since the table last found a clue: ${s.minutesSinceLastClue} (the table counts as stuck after ${s.stuckAfterMin}). Last hint: ${s.lastHintMin ?? 'never'}; next hint allowed from minute ${s.hintReadyAtMin}.`,
  );
  lines.push(
    `Votes: ${s.votes.cast}/${s.votes.of}${s.votes.open ? ' (vote open)' : ''}. Actions used: ${s.actionsUsed}/${s.maxActions}.`,
  );
  lines.push(
    '',
    'Guests (guest id · name as character · clues found · messages sent to characters · times you contacted them · can be contacted from minute):',
  );
  for (const g of s.guests)
    lines.push(
      `- ${g.id} · ${plain(g.name)} as ${g.character} (${g.role}) · ${g.cluesFound} · ${g.messagesSent} · ${g.contactsReceived} · ${g.canContactFromMin}`,
    );
  lines.push('', 'Clues the table has found:');
  for (const f of s.found)
    lines.push(`- ${f.id}: ${f.title} (minute ${f.minute}${f.foundBy ? `, by ${plain(f.foundBy)}` : ''})`);
  if (!s.found.length) lines.push('- none');
  lines.push('', 'Clues not found yet that you can act on:');
  for (const o of s.open)
    lines.push(
      `- ${o.id}: ${o.title} — found by ${o.howFound}. findable since minute ${o.findableFromMin}; hints so far: ${o.hintsGiven}; hint now: ${o.canHintNow ? 'yes' : 'no'}; release: ${o.releasableFromMin === null ? 'never' : o.canReleaseNow ? 'yes' : `from minute ${o.releasableFromMin}`}`,
    );
  if (!s.open.length) lines.push('- none');
  lines.push('', 'Characters you can speak as (reachable contacts):');
  for (const n of s.contacts)
    lines.push(`- ${n.id}: ${n.name}, ${n.title}. Tone: ${n.tone}. Knows: ${n.knows.join(' / ')}`);
  if (!s.contacts.length) lines.push('- none yet');
  lines.push('', 'Secret missions you can hand out early:');
  for (const m of s.missions)
    lines.push(
      `- ${m.id} → ${plain(m.guestName)} (${m.guestId}) ${m.canGiveNow ? 'now' : `from minute ${m.fromMin}`}`,
    );
  if (!s.missions.length) lines.push('- none');
  lines.push('', 'Recent events:');
  for (const r of s.recent) lines.push(`- ${r}`);
  return lines.join('\n');
}

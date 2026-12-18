import { applySkin, getStory, type Beat, type Clue, type Npc, type Story, type UnlockRule } from '@mn/story';
import type { GuestRow, Repo, SessionRow, UnlockRow } from '../db/repo.js';
import { guardText } from '../ai/guard.js';
import { fallbackReply } from '../ai/npc.js';

export type Now = () => number;

/** Where the engine reports changes; the realtime hub implements it. */
export interface Outbox {
  changed(sessionId: string): void;
  notify(sessionId: string, text: string): void;
}

export type NpcReplier = (args: {
  story: Story;
  session: SessionRow;
  guest: GuestRow;
  npcId: string;
  history: { sender: 'guest' | 'npc'; text: string }[];
  text: string;
}) => Promise<string>;

export class GameError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const PLAYER_TYPES = ['talker', 'detective', 'schemer', 'chill'] as const;
export type PlayerType = (typeof PLAYER_TYPES)[number];

/** Snapshot of everything the rules need for one session. */
export interface Ctx {
  session: SessionRow;
  story: Story;
  elapsedMin: number;
  unlocks: UnlockRow[];
  clues: Set<string>;
  beats: Set<string>;
  missions: Set<string>;
  firedBeats: Beat[];
}

export class Game {
  constructor(
    readonly repo: Repo,
    readonly now: Now,
    private readonly out: Outbox,
    private readonly replier: NpcReplier,
  ) {}

  // ── Reading state ────────────────────────────────────────────────────────

  story(session: SessionRow): Story {
    const s = getStory(session.story_id);
    if (!s) throw new GameError(500, `Unknown story ${session.story_id}`);
    return s;
  }

  elapsedMin(s: SessionRow, now = this.now()): number {
    if (!s.started_at) return 0;
    const until = s.ended_at ?? s.paused_at ?? now;
    const ms = (until - s.started_at - s.paused_ms) * s.speed + s.skipped_ms;
    return Math.max(0, ms / 60_000);
  }

  ctx(sessionId: string): Ctx {
    const session = this.repo.session(sessionId);
    if (!session) throw new GameError(404, 'Session not found');
    const story = this.story(session);
    const unlocks = this.repo.unlocks(sessionId);
    const beats = new Set(unlocks.filter((u) => u.kind === 'beat').map((u) => u.item_id));
    return {
      session,
      story,
      elapsedMin: this.elapsedMin(session),
      unlocks,
      clues: new Set(unlocks.filter((u) => u.kind === 'clue').map((u) => u.item_id)),
      beats,
      missions: new Set(unlocks.filter((u) => u.kind === 'mission').map((u) => u.item_id)),
      firedBeats: story.beats.filter((b) => beats.has(b.id)),
    };
  }

  /** Whether a time/start rule is satisfied (used for posts, missions, the stream VOD). */
  static ruleMet(rule: UnlockRule, c: Ctx): boolean {
    switch (rule.type) {
      case 'start':
        return true;
      case 'time':
        return c.session.started_at != null && c.elapsedMin >= rule.atMin;
      default:
        return false;
    }
  }

  static openContacts(c: Ctx): Set<string> {
    return new Set(c.firedBeats.flatMap((b) => b.openContacts));
  }

  static voteOpen(c: Ctx): boolean {
    return c.firedBeats.some((b) => b.openVote);
  }

  /** A clue the table could find right now by itself (so a hint toward it makes sense). */
  static findable(c: Ctx, k: Clue): boolean {
    if (c.clues.has(k.id) || c.elapsedMin < k.hintFromMin) return false;
    const r = k.unlock;
    return r.type === 'qr' || r.type === 'answer' || (r.type === 'npc' && Game.openContacts(c).has(r.npc));
  }

  static missionVisible(c: Ctx, m: Story['missions'][number]): boolean {
    return Game.ruleMet(m.unlock, c) || c.missions.has(m.id);
  }

  /** Game minute of the most recent event of a type (its payload carries gameMin), or -Infinity. */
  lastEventMin(sessionId: string, type: string, match?: (p: Record<string, unknown>) => boolean): number {
    const events = this.repo.events(sessionId, type, 200);
    for (let i = events.length - 1; i >= 0; i--) {
      const p = events[i]!.payload as Record<string, unknown>;
      if (typeof p.gameMin === 'number' && (!match || match(p))) return p.gameMin;
    }
    return -Infinity;
  }

  // ── Host actions ─────────────────────────────────────────────────────────

  createSession(opts: { storyId: string; skin?: string; hidingPlace?: string; speed?: number }): SessionRow {
    const story = getStory(opts.storyId);
    if (!story) throw new GameError(404, 'Unknown story');
    const skin = opts.skin ?? story.defaultSkin;
    if (!story.skins[skin]) throw new GameError(400, 'Unknown skin');
    const now = this.now();
    const s = this.repo.createSession({
      storyId: story.id,
      skin,
      hidingPlace: opts.hidingPlace ?? '',
      speed: opts.speed ?? 1,
      now,
    });
    for (const c of story.clues)
      if (c.unlock.type === 'start')
        this.repo.unlock({ sessionId: s.id, kind: 'clue', itemId: c.id, source: 'start', now, gameMin: 0 });
    this.repo.event(s.id, 'created', { storyId: story.id, skin }, now);
    return s;
  }

  setup(sessionId: string, patch: { hidingPlace?: string }): void {
    if (patch.hidingPlace !== undefined)
      this.repo.updateSession(sessionId, { hiding_place: patch.hidingPlace.trim().slice(0, 200) });
    this.out.changed(sessionId);
  }

  start(sessionId: string): void {
    const s = this.mustSession(sessionId);
    if (s.status !== 'pregame') throw new GameError(409, 'Already started');
    const story = this.story(s);
    const cast = this.repo.guests(sessionId).map((g) => g.character_id);
    const missingCore = story.characters.filter((c) => c.core && !cast.includes(c.id));
    if (missingCore.length)
      throw new GameError(409, `חסרים שחקנים לדמויות: ${missingCore.map((c) => c.name).join(', ')}`);
    const now = this.now();
    this.repo.updateSession(sessionId, { status: 'live', started_at: now });
    this.repo.event(sessionId, 'started', {}, now);
    this.tick(sessionId);
    this.out.changed(sessionId);
  }

  pause(sessionId: string): void {
    const s = this.mustSession(sessionId);
    if (s.status !== 'live') throw new GameError(409, 'Not live');
    this.repo.updateSession(sessionId, { status: 'paused', paused_at: this.now() });
    this.out.changed(sessionId);
  }

  resume(sessionId: string): void {
    const s = this.mustSession(sessionId);
    if (s.status !== 'paused' || s.paused_at == null) throw new GameError(409, 'Not paused');
    const now = this.now();
    this.repo.updateSession(sessionId, {
      status: 'live',
      paused_at: null,
      paused_ms: s.paused_ms + (now - s.paused_at),
    });
    this.tick(sessionId);
    this.out.changed(sessionId);
  }

  /** Jump the game clock to the next beat. */
  skip(sessionId: string): string | null {
    const c = this.ctx(sessionId);
    if (c.session.status !== 'live') throw new GameError(409, 'Not live');
    const next = c.story.beats.find((b) => !c.beats.has(b.id));
    if (!next) return null;
    const gap = Math.max(0, next.atMin - c.elapsedMin) * 60_000;
    this.repo.updateSession(sessionId, { skipped_ms: c.session.skipped_ms + gap + 1 });
    this.tick(sessionId);
    return next.label;
  }

  /** Nudge the table toward the earliest clue they could find now but haven't. */
  hint(sessionId: string): string | null {
    const c = this.ctx(sessionId);
    const clue = c.story.clues.find((k) => k.hint && Game.findable(c, k));
    if (!clue?.hint) return null;
    const now = this.now();
    this.repo.event(sessionId, 'hint', { clue: clue.id, by: 'host', gameMin: c.elapsedMin }, now);
    this.notify(sessionId, `💡 רמז: ${clue.hint}`);
    return clue.hint;
  }

  end(sessionId: string): void {
    this.repo.updateSession(sessionId, { status: 'ended', ended_at: this.now() });
    this.out.changed(sessionId);
  }

  // ── Guests ───────────────────────────────────────────────────────────────

  join(inviteCode: string, name: string, playerType: PlayerType | null): GuestRow {
    const s = this.repo.sessionByInvite(inviteCode);
    if (!s) throw new GameError(404, 'הזמנה לא נמצאה');
    if (s.status === 'ended') throw new GameError(409, 'הערב הסתיים');
    const story = this.story(s);
    const taken = new Set(this.repo.guests(s.id).map((g) => g.character_id));
    if (taken.size >= story.maxPlayers) throw new GameError(409, 'כל הדמויות תפוסות');
    const characterId = Game.cast(story, taken, playerType);
    if (!characterId) throw new GameError(409, 'כל הדמויות תפוסות');
    const guest = this.repo.addGuest({
      sessionId: s.id,
      name: oneLine(name),
      characterId,
      playerType,
      now: this.now(),
    });
    this.repo.event(s.id, 'joined', { guest: guest.id, character: characterId }, this.now());
    this.out.changed(s.id);
    return guest;
  }

  /** Core characters first (the solution needs them), then the best fit for the player's type. */
  static cast(story: Story, taken: Set<string>, playerType: PlayerType | null): string | undefined {
    const free = story.characters.filter((c) => !taken.has(c.id));
    const core = free.filter((c) => c.core);
    const pool = core.length ? core : free;
    const fit = playerType ? pool.find((c) => c.fits.includes(playerType)) : undefined;
    return (fit ?? pool[0])?.id;
  }

  toolAnswer(guest: GuestRow, toolId: string, value: string): { clue: string | null } {
    const c = this.playing(guest.session_id);
    if (!c.story.tools.some((t) => t.id === toolId)) throw new GameError(404, 'Unknown tool');
    const v = value.replace(/[\s#-]/g, '').toLowerCase();
    const hit = c.story.clues.find(
      (k) =>
        k.unlock.type === 'answer' &&
        k.unlock.tool === toolId &&
        k.unlock.accept.some((a) => a.toLowerCase() === v),
    );
    this.repo.event(
      c.session.id,
      'tool',
      { guest: guest.id, tool: toolId, value: v, hit: hit?.id ?? null },
      this.now(),
    );
    if (hit) this.unlockClue(c, hit.id, 'answer', guest);
    return { clue: hit?.id ?? null };
  }

  scanQr(guest: GuestRow, code: string): { clues: string[] } {
    const c = this.playing(guest.session_id);
    const v = code.trim().toUpperCase();
    const hits = c.story.clues.filter((k) => k.unlock.type === 'qr' && k.unlock.code.toUpperCase() === v);
    for (const h of hits) this.unlockClue(c, h.id, 'qr', guest);
    return { clues: hits.map((h) => h.id) };
  }

  async npcMessage(guest: GuestRow, npcId: string, text: string): Promise<{ reply: string }> {
    const c = this.playing(guest.session_id);
    const npc = c.story.npcs.find((n) => n.id === npcId);
    if (!npc || !Game.openContacts(c).has(npcId)) throw new GameError(404, 'איש הקשר לא זמין');
    const clean = text.trim().slice(0, 500);
    if (!clean) throw new GameError(400, 'Empty message');
    const history = this.repo
      .messages(c.session.id, guest.id)
      .filter((m) => m.npc_id === npcId)
      .map((m) => ({ sender: m.sender, text: m.text }));
    this.repo.addMessage({
      sessionId: c.session.id,
      guestId: guest.id,
      npcId,
      sender: 'guest',
      text: clean,
      now: this.now(),
    });
    this.out.changed(c.session.id);

    let reply = await this.replier({
      story: c.story,
      session: c.session,
      guest,
      npcId,
      history,
      text: clean,
    });
    // Second line of defence: nothing that spoils the solution reaches a phone.
    const skin = c.story.skins[c.session.skin] ?? {};
    const skinnedNpc = applySkin(npc, skin);
    const verdict = guardText({
      story: applySkin(c.story, skin),
      text: reply,
      allowed: npcCorpus(skinnedNpc),
      forbidden: lockedClueText(c, applySkin(c.story, skin)),
    });
    if (!verdict.ok) {
      this.repo.event(
        c.session.id,
        'guard_block',
        { source: `npc:${npcId}`, guest: guest.id, reasons: verdict.reasons, text: reply },
        this.now(),
      );
      reply = fallbackReply(skinnedNpc, clean);
    }
    this.repo.addMessage({
      sessionId: c.session.id,
      guestId: guest.id,
      npcId,
      sender: 'npc',
      text: reply,
      now: this.now(),
    });

    // Keyword rules look at what the guest asked, so clue unlocks don't depend on the AI's wording.
    const lower = clean.toLowerCase();
    const fresh = this.ctx(c.session.id);
    for (const k of fresh.story.clues) {
      if (
        k.unlock.type === 'npc' &&
        k.unlock.npc === npcId &&
        k.unlock.keywords.some((w) => lower.includes(w.toLowerCase()))
      ) {
        this.unlockClue(fresh, k.id, `npc:${npcId}`, guest);
      }
    }
    this.out.changed(c.session.id);
    return { reply };
  }

  accuse(guest: GuestRow, suspects: string[]): void {
    const c = this.ctx(guest.session_id);
    if (!Game.voteOpen(c) || c.session.status === 'ended') throw new GameError(409, 'ההצבעה עוד לא נפתחה');
    const cast = new Set(this.repo.guests(c.session.id).map((g) => g.character_id));
    const unique = [...new Set(suspects)];
    if (
      !unique.length ||
      unique.length > c.story.accusation.maxSuspects ||
      unique.some((s) => !cast.has(s))
    ) {
      throw new GameError(400, 'Invalid suspects');
    }
    this.repo.accuse(c.session.id, guest.id, unique, this.now());
    this.out.changed(c.session.id);
  }

  // ── Game master actions ──────────────────────────────────────────────────
  // The AI game master acts only through these. Each one checks the story's rules and
  // throws a GameError (422) with a reason the game master can read and correct.

  gmReleaseClue(sessionId: string, clueId: string): string {
    const c = this.playing(sessionId);
    const clue = c.story.clues.find((k) => k.id === clueId);
    if (!clue) throw new GameError(422, `unknown clue "${clueId}"`);
    if (c.clues.has(clue.id)) throw new GameError(422, `clue "${clueId}" is already found`);
    if (clue.gmReleaseFromMin === undefined || clue.audience !== 'all')
      throw new GameError(422, `clue "${clueId}" can't be released by the game master`);
    if (c.elapsedMin < clue.gmReleaseFromMin)
      throw new GameError(422, `clue "${clueId}" can be released from minute ${clue.gmReleaseFromMin}`);
    const r = clue.unlock;
    if (r.type === 'after' && !c.clues.has(r.clue))
      throw new GameError(422, `clue "${clueId}" needs clue "${r.clue}" first`);
    this.repo.unlock({
      sessionId,
      kind: 'clue',
      itemId: clue.id,
      source: 'gm',
      now: this.now(),
      gameMin: c.elapsedMin,
    });
    const title = applySkin(clue.title, c.story.skins[c.session.skin] ?? {});
    this.notify(sessionId, `🔍 ראיה חדשה: ${title}`);
    this.tick(sessionId);
    return `released "${title}"`;
  }

  gmHint(sessionId: string, clueId: string): string {
    const c = this.playing(sessionId);
    const clue = c.story.clues.find((k) => k.id === clueId);
    if (!clue) throw new GameError(422, `unknown clue "${clueId}"`);
    if (!clue.hint) throw new GameError(422, `clue "${clueId}" has no hint`);
    if (!Game.findable(c, clue))
      throw new GameError(422, `clue "${clueId}" is already found or can't be found yet`);
    const last = this.lastEventMin(sessionId, 'hint');
    const cooldown = c.story.gm.hintCooldownMin;
    if (c.elapsedMin - last < cooldown)
      throw new GameError(
        422,
        `a hint was given at minute ${Math.floor(last)}; wait until minute ${Math.ceil(last + cooldown)}`,
      );
    this.repo.event(sessionId, 'hint', { clue: clue.id, by: 'gm', gameMin: c.elapsedMin }, this.now());
    this.notify(sessionId, `💡 רמז: ${clue.hint}`);
    return `hinted toward "${applySkin(clue.title, c.story.skins[c.session.skin] ?? {})}"`;
  }

  gmMission(sessionId: string, guestId: string, missionId: string): string {
    const c = this.playing(sessionId);
    const guest = this.repo.guests(sessionId).find((g) => g.id === guestId);
    if (!guest) throw new GameError(422, `unknown guest "${guestId}"`);
    const m = c.story.missions.find((x) => x.id === missionId);
    if (!m) throw new GameError(422, `unknown mission "${missionId}"`);
    if (m.character !== guest.character_id)
      throw new GameError(422, `mission "${missionId}" belongs to another character`);
    if (m.gmFromMin === undefined)
      throw new GameError(422, `mission "${missionId}" can't be handed out early`);
    if (c.elapsedMin < m.gmFromMin)
      throw new GameError(422, `mission "${missionId}" can be handed out from minute ${m.gmFromMin}`);
    if (Game.missionVisible(c, m))
      throw new GameError(422, `${guest.name} already has mission "${missionId}"`);
    this.repo.unlock({
      sessionId,
      kind: 'mission',
      itemId: m.id,
      source: 'gm',
      now: this.now(),
      gameMin: c.elapsedMin,
      guestId,
    });
    this.repo.event(sessionId, 'notify', { text: '🤫 מישהו כאן קיבל משימה סודית.' }, this.now());
    this.out.notify(sessionId, '🤫 מישהו כאן קיבל משימה סודית.');
    this.out.changed(sessionId);
    return `gave ${oneLine(guest.name)} mission "${m.id}"`;
  }

  /** An in-character text message from an NPC to one guest, written by the game master. */
  gmMessage(sessionId: string, npcId: string, guestId: string, text: string): string {
    const { c, npc, guest } = this.gmContact(sessionId, npcId, guestId);
    const clean = text.trim();
    if (!clean || clean.length > 280) throw new GameError(422, 'text must be 1-280 characters');
    const skin = c.story.skins[c.session.skin] ?? {};
    const story = applySkin(c.story, skin);
    const verdict = guardText({
      story,
      text: clean,
      // Not the NPC's under-pressure lines: those are earned by asking, never volunteered.
      allowed: [npc.opening, ...npc.knows, ...npc.dodges]
        .map((t) => applySkin(t, skin))
        .concat(story.premise, foundClueText(c, story)),
      forbidden: lockedClueText(c, story),
    });
    if (!verdict.ok) {
      this.repo.event(
        sessionId,
        'guard_block',
        { source: `gm:${npcId}`, guest: guestId, reasons: verdict.reasons, text: clean },
        this.now(),
      );
      // The reasons stay in the event log: telling the game master which name tripped the
      // guard would tell it who the culprits are.
      throw new GameError(
        422,
        "message blocked by the spoiler guard. Rephrase without naming or hinting at anyone's guilt and without describing evidence the table hasn't found.",
      );
    }
    this.deliverAsNpc(c, npc, guest, clean);
    return `${npc.name} texted ${oneLine(guest.name)}`;
  }

  /**
   * The game master asks an NPC to call a guest. Until voice (phase 5) is connected, the
   * call arrives as a missed-call note in the chat (the opening line is already shown there).
   */
  gmCall(sessionId: string, npcId: string, guestId: string, reason: string): string {
    const { c, npc, guest } = this.gmContact(sessionId, npcId, guestId);
    this.repo.event(
      sessionId,
      'call_request',
      { npc: npcId, guest: guestId, reason: reason.slice(0, 200), gameMin: c.elapsedMin },
      this.now(),
    );
    const skin = c.story.skins[c.session.skin] ?? {};
    this.deliverAsNpc(
      c,
      npc,
      guest,
      `📞 שיחה שלא נענתה מ${applySkin(npc.name, skin)}. אפשר לחזור בהודעה כאן.`,
    );
    return `${npc.name} called ${oneLine(guest.name)} (delivered as a missed call)`;
  }

  /** Pull the next beat forward a little, to keep a fast table moving. */
  gmTriggerBeat(sessionId: string, beatId: string): string {
    const c = this.playing(sessionId);
    const next = c.story.beats.find((b) => !c.beats.has(b.id));
    if (!next || next.id !== beatId)
      throw new GameError(422, `only the next beat${next ? ` ("${next.id}")` : ''} can be triggered`);
    if (next.finale) throw new GameError(422, "the finale runs on the clock; it can't be triggered early");
    const gap = next.atMin - c.elapsedMin;
    const max = c.story.gm.pullBeatMaxMin;
    if (gap > max)
      throw new GameError(422, `beat "${beatId}" is ${Math.ceil(gap)} minutes away; the limit is ${max}`);
    this.repo.updateSession(sessionId, { skipped_ms: c.session.skipped_ms + Math.max(0, gap) * 60_000 + 1 });
    this.tick(sessionId);
    return `triggered "${next.label}" ${Math.max(0, Math.round(gap))} min early`;
  }

  setGmMode(sessionId: string, mode: 'auto' | 'off'): void {
    this.mustSession(sessionId);
    this.repo.updateSession(sessionId, { gm_mode: mode });
    this.out.changed(sessionId);
  }

  private gmContact(
    sessionId: string,
    npcId: string,
    guestId: string,
  ): { c: Ctx; npc: Npc; guest: GuestRow } {
    const c = this.playing(sessionId);
    const npc = c.story.npcs.find((n) => n.id === npcId);
    if (!npc) throw new GameError(422, `unknown character "${npcId}"`);
    if (!Game.openContacts(c).has(npcId)) throw new GameError(422, `${npc.name} isn't reachable yet`);
    const guest = this.repo.guests(sessionId).find((g) => g.id === guestId);
    if (!guest) throw new GameError(422, `unknown guest "${guestId}"`);
    const last = this.lastEventMin(sessionId, 'gm_contact', (p) => p.guest === guestId);
    const cooldown = c.story.gm.messageCooldownMin;
    if (c.elapsedMin - last < cooldown)
      throw new GameError(
        422,
        `${guest.name} was contacted at minute ${Math.floor(last)}; wait until minute ${Math.ceil(last + cooldown)}`,
      );
    return { c, npc, guest };
  }

  private deliverAsNpc(c: Ctx, npc: Npc, guest: GuestRow, text: string): void {
    const now = this.now();
    this.repo.addMessage({
      sessionId: c.session.id,
      guestId: guest.id,
      npcId: npc.id,
      sender: 'npc',
      text,
      now,
    });
    this.repo.event(c.session.id, 'gm_contact', { npc: npc.id, guest: guest.id, gameMin: c.elapsedMin }, now);
    this.out.changed(c.session.id);
  }

  // ── Clock ────────────────────────────────────────────────────────────────

  /** Fire due beats and time-based unlocks. Returns true if anything changed. */
  tick(sessionId: string): boolean {
    let c = this.ctx(sessionId);
    if (c.session.status !== 'live' && c.session.status !== 'finale') return false;
    let changed = false;
    const now = this.now();

    for (const beat of c.story.beats) {
      if (c.beats.has(beat.id) || beat.atMin > c.elapsedMin) continue;
      this.repo.unlock({
        sessionId,
        kind: 'beat',
        itemId: beat.id,
        source: 'clock',
        now,
        gameMin: c.elapsedMin,
      });
      this.repo.event(sessionId, 'beat', { beat: beat.id }, now);
      for (const id of beat.release)
        this.repo.unlock({
          sessionId,
          kind: 'clue',
          itemId: id,
          source: `beat:${beat.id}`,
          now,
          gameMin: c.elapsedMin,
        });
      if (beat.finale) this.repo.updateSession(sessionId, { status: 'finale' });
      if (beat.notify) this.notify(sessionId, beat.notify, false);
      changed = true;
    }

    // Time and after-rules can chain, so run to a fixpoint.
    for (let guard = 0; guard < 20; guard++) {
      c = this.ctx(sessionId);
      let round = false;
      for (const k of c.story.clues) {
        if (c.clues.has(k.id)) continue;
        const r = k.unlock;
        let due = r.type === 'start' || (r.type === 'time' && c.elapsedMin >= r.atMin);
        if (r.type === 'after') {
          const dep = c.unlocks.find((u) => u.kind === 'clue' && u.item_id === r.clue);
          due = !!dep && c.elapsedMin >= dep.game_min + r.delayMin;
        }
        if (
          due &&
          this.repo.unlock({
            sessionId,
            kind: 'clue',
            itemId: k.id,
            source: r.type,
            now,
            gameMin: c.elapsedMin,
          })
        )
          round = changed = true;
      }
      if (!round) break;
    }

    if (changed) this.out.changed(sessionId);
    return changed;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private notify(sessionId: string, raw: string, push = true): void {
    const s = this.repo.session(sessionId);
    const text = s ? applySkin(raw, this.story(s).skins[s.skin] ?? {}) : raw;
    this.repo.event(sessionId, 'notify', { text }, this.now());
    this.out.notify(sessionId, text);
    if (push) this.out.changed(sessionId);
  }

  private unlockClue(c: Ctx, clueId: string, source: string, guest: GuestRow): void {
    if (
      this.repo.unlock({
        sessionId: c.session.id,
        kind: 'clue',
        itemId: clueId,
        source,
        now: this.now(),
        gameMin: c.elapsedMin,
        guestId: guest.id,
      })
    ) {
      const clue = c.story.clues.find((k) => k.id === clueId);
      this.notify(c.session.id, `🔍 ראיה חדשה: ${clue?.title ?? clueId} (נמצאה ע״י ${guest.name})`);
    }
  }

  private mustSession(id: string): SessionRow {
    const s = this.repo.session(id);
    if (!s) throw new GameError(404, 'Session not found');
    return s;
  }

  private playing(sessionId: string): Ctx {
    const c = this.ctx(sessionId);
    if (c.session.status !== 'live' && c.session.status !== 'finale')
      throw new GameError(409, 'הערב לא פעיל כרגע');
    return c;
  }
}

/** Everything an NPC may say: its own knowledge boundary and scripted lines. */
export function npcCorpus(npc: Npc): string[] {
  return [
    npc.opening,
    ...npc.knows,
    ...npc.dodges,
    ...npc.underPressure,
    ...npc.fallback.map((f) => f.reply),
    npc.fallbackDefault,
  ];
}

function foundClueText(c: Ctx, story: Story): string[] {
  return story.clues.filter((k) => c.clues.has(k.id)).flatMap((k) => [k.title, k.summary, k.body]);
}

function lockedClueText(c: Ctx, story: Story): string[] {
  return story.clues.filter((k) => !c.clues.has(k.id)).flatMap((k) => [k.summary, k.body]);
}

/** Player-typed names: one short plain line (they reach prompts and logs). */
export function oneLine(name: string): string {
  return name
    .replace(/[\p{C}\n\r]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

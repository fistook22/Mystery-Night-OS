import fs from "fs";
import path from "path";
import { randomUUID, randomBytes, randomInt } from "crypto";
import type { ServerResponse } from "http";
import type {
  ActivityEntry, GameState, GameStatus, GuestAssignment, InboxMessage, ScreenEvent, SSEMessage, SSERole,
} from "../types";

type SSEClient = { id: string; res: ServerResponse; role: SSERole; token?: string };

const DATA_DIR = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
const MAX_ACTIVITY = 300;

export function newGuestToken(): string {
  return randomBytes(4).toString("hex");
}

/** A 4-digit join code not used by any other guest in the list. */
export function newGuestCode(taken: string[]): string {
  for (;;) {
    const code = String(randomInt(1000, 10000));
    if (!taken.includes(code)) return code;
  }
}

class StateManager {
  private state: GameState | null = null;
  private clients: SSEClient[] = [];

  constructor() {
    this.load();
  }

  // ── Persistence ──────────────────────────────────────────────────────────
  private load(): void {
    try {
      if (!fs.existsSync(STATE_FILE)) return;
      this.state = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8")) as GameState;
      console.log(`[State] Restored session ${this.state.sessionId} (${this.state.status}) from ${STATE_FILE}`);
    } catch (err) {
      console.error(`[State] Could not read ${STATE_FILE}, starting fresh:`, err);
      this.state = null;
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      if (!this.state) {
        if (fs.existsSync(STATE_FILE)) fs.renameSync(STATE_FILE, `${STATE_FILE}.${Date.now()}.bak`);
        return;
      }
      // Write-then-rename so a crash mid-write never leaves a corrupt file
      const tmp = `${STATE_FILE}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, STATE_FILE);
    } catch (err) {
      console.error("[State] Failed to save state:", err);
    }
  }

  /** Persist and push the new state to every viewer. Call after any mutation. */
  commit(): void {
    this.save();
    this.pushState();
  }

  // ── Session lifecycle ────────────────────────────────────────────────────
  createSession(scenarioId: string, guests: GuestAssignment[], hostPhone?: string): GameState {
    this.state = {
      sessionId: randomUUID(),
      scenarioId,
      status: "setup",
      createdAt: new Date().toISOString(),
      pausedMs: 0,
      currentEventIndex: -1,
      autoAdvance: false,
      guests,
      completedEventIds: [],
      wildcardCount: 0,
      wildcardPool: [],
      hostPhone,
      activity: [],
    };
    this.log({ level: "info", kind: "system", title: "Night set up", detail: `${guests.length} guests` });
    return this.state;
  }

  clearSession(): void {
    this.state = null;
    this.commit();
    this.emit("screen", "screen_update", null);
  }

  getState(): GameState | null {
    return this.state;
  }

  requireState(): GameState {
    if (!this.state) throw new Error("No active session");
    return this.state;
  }

  setStatus(status: GameStatus): void {
    const s = this.requireState();
    const now = Date.now();
    if (status === "paused" && s.status !== "paused") s.pausedAt = new Date(now).toISOString();
    if (status !== "paused" && s.status === "paused" && s.pausedAt) {
      s.pausedMs += now - new Date(s.pausedAt).getTime();
      s.pausedAt = undefined;
    }
    if (status === "active" && !s.startedAt) s.startedAt = new Date(now).toISOString();
    s.status = status;
    this.commit();
  }

  /** Milliseconds the night has been running, not counting pauses. */
  elapsedMs(): number {
    const s = this.state;
    if (!s?.startedAt) return 0;
    const end = s.status === "paused" && s.pausedAt ? new Date(s.pausedAt).getTime() : Date.now();
    return Math.max(0, end - new Date(s.startedAt).getTime() - s.pausedMs);
  }

  advanceEvent(): number {
    const s = this.requireState();
    s.currentEventIndex++;
    s.currentEventElapsedMs = this.elapsedMs();
    this.commit();
    return s.currentEventIndex;
  }

  markEventCompleted(eventId: string): void {
    const s = this.requireState();
    if (!s.completedEventIds.includes(eventId)) s.completedEventIds.push(eventId);
    this.commit();
  }

  setScreen(event: ScreenEvent): void {
    const s = this.requireState();
    s.lastScreenEvent = event;
    this.save();
    this.emit("screen", "screen_update", event);
  }

  // ── Guests ───────────────────────────────────────────────────────────────
  findGuestByCode(code: string): GuestAssignment | undefined {
    return this.state?.guests.find((g) => g.code === code);
  }

  findGuestByToken(token: string): GuestAssignment | undefined {
    return this.state?.guests.find((g) => g.token === token);
  }

  addInbox(guest: GuestAssignment, msg: Omit<InboxMessage, "at">): void {
    const entry: InboxMessage = { at: new Date().toISOString(), ...msg };
    guest.inbox.push(entry);
    this.save();
    this.emitToGuest(guest.token, "inbox", entry);
  }

  // ── Host activity feed ───────────────────────────────────────────────────
  log(entry: Omit<ActivityEntry, "at">): void {
    const full: ActivityEntry = { at: new Date().toISOString(), ...entry };
    const tag = entry.level === "error" ? "✖" : entry.level === "warn" ? "!" : "·";
    console.log(`[${entry.kind}] ${tag} ${entry.title}${entry.detail ? ` — ${entry.detail}` : ""}`);
    if (!this.state) return;
    this.state.activity.push(full);
    if (this.state.activity.length > MAX_ACTIVITY) this.state.activity.splice(0, this.state.activity.length - MAX_ACTIVITY);
    this.save();
    this.emit("host", "activity", full);
  }

  // ── SSE ──────────────────────────────────────────────────────────────────
  registerSSEClient(res: ServerResponse, role: SSERole, token?: string): string {
    const client: SSEClient = { id: randomUUID(), res, role, token };
    this.clients.push(client);
    if (role === "guest" && token) this.guestPresenceChanged(token);
    // Bring the new viewer up to date immediately
    this.write(client, "state", this.viewFor(client));
    if (role === "screen" && this.state?.lastScreenEvent && this.state.status !== "setup") {
      this.write(client, "screen_update", this.state.lastScreenEvent);
    }
    return client.id;
  }

  removeSSEClient(id: string): void {
    const client = this.clients.find((c) => c.id === id);
    this.clients = this.clients.filter((c) => c.id !== id);
    if (client?.role === "guest" && client.token) this.guestPresenceChanged(client.token);
  }

  /** Tokens of guests whose private page is open right now. */
  onlineGuests(): string[] {
    return [...new Set(this.clients.filter((c) => c.role === "guest" && c.token).map((c) => c.token!))];
  }

  private guestPresenceChanged(token: string): void {
    const guest = this.findGuestByToken(token);
    if (!guest) return;
    guest.lastSeenAt = new Date().toISOString();
    this.save();
    for (const host of this.clients.filter((c) => c.role === "host")) this.write(host, "state", this.viewFor(host));
  }

  emit(role: SSERole, type: SSEMessage["type"], payload: unknown): void {
    for (const client of this.clients.filter((c) => c.role === role)) this.write(client, type, payload);
  }

  emitToGuest(token: string, type: SSEMessage["type"], payload: unknown): void {
    for (const client of this.clients.filter((c) => c.role === "guest" && c.token === token)) {
      this.write(client, type, payload);
    }
  }

  private pushState(): void {
    for (const client of this.clients) this.write(client, "state", this.viewFor(client));
  }

  /** Each role sees only what it should: phones and secrets stay on the host. */
  private viewFor(client: SSEClient): unknown {
    const s = this.state;
    if (client.role === "host") return s && { ...s, online: this.onlineGuests() };
    if (client.role === "screen") return s ? { status: s.status, scenarioId: s.scenarioId } : null;
    const guest = client.token ? this.findGuestByToken(client.token) : undefined;
    return s && guest ? { status: s.status, guestName: guest.guestName } : null;
  }

  private write(client: SSEClient, type: SSEMessage["type"], payload: unknown): void {
    try {
      client.res.write(`data: ${JSON.stringify({ type, payload, timestamp: new Date().toISOString() })}\n\n`);
    } catch {
      this.removeSSEClient(client.id);
    }
  }
}

export const stateManager = new StateManager();

import type { GuestAssignment } from "../types";
import { stateManager, newGuestToken, newGuestCode } from "../services/state";
import { loadScenario } from "../services/scenario";
import { normalizePhone } from "../services/phone";
import { advance, fireWildcard, prepareWildcards } from "../services/orchestrator";
import { prepareBriefing } from "../services/messaging";
import { inviteText } from "../services/texts";
import { ApiError } from "./util";

interface SetupPayload {
  scenarioId: string;
  guests: Array<{ guestName: string; characterId: string; phone: string }>;
  hostPhone?: string;
}

/**
 * Creates the night (or updates its guest list) before it starts, so invites,
 * confirmations and briefings all belong to one session.
 */
export function setup(body: SetupPayload) {
  const { scenarioId, hostPhone } = body;
  if (!scenarioId) throw new ApiError(400, "Choose a scenario");
  if (!Array.isArray(body.guests) || !body.guests.length) throw new ApiError(400, "Add at least one guest");

  const scenario = loadScenario(scenarioId);
  const current = stateManager.getState();
  if (current && (current.status === "active" || current.status === "paused")) {
    throw new ApiError(409, "A night is already running. End it before setting up a new one.");
  }

  const guests = body.guests.map((g) => ({
    guestName: String(g.guestName ?? "").trim(),
    characterId: String(g.characterId ?? ""),
    phone: normalizePhone(g.phone),
  }));

  const problems: string[] = [];
  const seenChars = new Set<string>();
  const seenPhones = new Set<string>();
  guests.forEach((g, i) => {
    const label = g.guestName || `Guest ${i + 1}`;
    if (!g.guestName) problems.push(`${label}: name is missing`);
    if (!scenario.characters.some((c) => c.id === g.characterId)) problems.push(`${label}: pick a character`);
    if (seenChars.has(g.characterId)) problems.push(`${label}: character is already taken`);
    if (g.phone.length < 9) problems.push(`${label}: phone number looks wrong`);
    if (g.phone && seenPhones.has(g.phone)) problems.push(`${label}: phone number is used twice`);
    seenChars.add(g.characterId);
    seenPhones.add(g.phone);
  });
  if (problems.length) throw new ApiError(400, problems.join("\n"));

  // Keep progress (invites, confirmations, inbox) for guests who stay the same
  const reuse = current?.status === "setup" && current.scenarioId === scenarioId;
  const keep = reuse ? current!.guests : [];
  const codes = keep.map((k) => k.code);
  // Only a public address works from guests' homes; a Wi-Fi address would be a dead link
  const publicBase = process.env.PUBLIC_URL?.replace(/\/+$/, "");
  const assignments: GuestAssignment[] = guests.map((g) => {
    const prev = keep.find((k) => k.phone === g.phone && k.characterId === g.characterId);
    const base = prev
      ? { ...prev, guestName: g.guestName }
      : { ...g, token: newGuestToken(), code: newGuestCode(codes), inviteStatus: "not_sent" as const, briefingReady: false, briefingSent: false, inbox: [] };
    codes.push(base.code);
    const character = scenario.characters.find((c) => c.id === g.characterId)!;
    return {
      ...base,
      inviteText: inviteText({
        guestName: g.guestName, character, scenario, code: base.code,
        pageUrl: publicBase && `${publicBase}/g/${base.token}`,
      }),
    };
  });

  if (reuse) {
    current!.guests = assignments;
    current!.hostPhone = normalizePhone(hostPhone) || undefined;
    stateManager.log({ level: "info", kind: "system", title: "Guest list updated", detail: `${assignments.length} guests` });
    stateManager.commit();
  } else {
    stateManager.createSession(scenarioId, assignments, normalizePhone(hostPhone) || undefined);
    stateManager.commit();
  }
  void prepareWildcards();
  return stateManager.getState();
}

function targets(token?: string): GuestAssignment[] {
  const state = stateManager.requireState();
  if (!token) return state.guests;
  const guest = stateManager.findGuestByToken(token);
  if (!guest) throw new ApiError(404, "Guest not found");
  return [guest];
}

/** Writes the character files and puts them on the guests' pages, ready to send. */
export async function brief(body: { token?: string }) {
  const state = stateManager.requireState();
  const scenario = loadScenario(state.scenarioId);
  const list = targets(body.token).filter((g) => body.token || !g.briefingReady);
  await Promise.all(list.map((g) => prepareBriefing(g, scenario)));
  return { prepared: list.length };
}

/** The host records what they sent from their own WhatsApp, and who said yes. */
export function mark(body: { token?: string; inviteStatus?: GuestAssignment["inviteStatus"]; briefingSent?: boolean }) {
  if (!body.token) throw new ApiError(400, "Which guest?");
  const [guest] = targets(body.token);
  if (body.inviteStatus) {
    if (!["not_sent", "sent", "confirmed", "declined"].includes(body.inviteStatus)) throw new ApiError(400, "Unknown invite status");
    // Opening the invite again must not undo a confirmation
    if (!(body.inviteStatus === "sent" && (guest.inviteStatus === "confirmed" || guest.inviteStatus === "declined"))) {
      guest.inviteStatus = body.inviteStatus;
    }
  }
  if (typeof body.briefingSent === "boolean") guest.briefingSent = body.briefingSent;
  stateManager.commit();
  return { ok: true };
}

export async function start() {
  const state = stateManager.requireState();
  if (state.status !== "setup") throw new ApiError(409, "The night has already started");
  stateManager.setStatus("active");
  stateManager.log({ level: "info", kind: "system", title: "The night has started" });
  const result = await advance();
  return { ok: true, index: result.index, total: result.total, label: result.event.label };
}

/**
 * fromIndex is the event the host was looking at when they pressed Next, so a
 * double tap or a second host device can't skip an event.
 */
export async function next(body: { fromIndex?: number }) {
  const state = stateManager.requireState();
  if (state.status !== "active") throw new ApiError(409, state.status === "paused" ? "Resume the night first" : "The night isn't running");
  if (typeof body.fromIndex === "number" && body.fromIndex !== state.currentEventIndex) {
    throw new ApiError(409, "Already moved on to the next event");
  }
  try {
    const { event, index, total } = await advance();
    return { ok: true, eventId: event.id, label: event.label, index, total };
  } catch (err) {
    throw new ApiError(409, (err as Error).message);
  }
}

export function pause() {
  if (stateManager.getState()?.status !== "active") throw new ApiError(409, "The night isn't running");
  stateManager.setStatus("paused");
  stateManager.log({ level: "info", kind: "system", title: "Paused" });
  return { ok: true };
}

export function resume() {
  if (stateManager.getState()?.status !== "paused") throw new ApiError(409, "The night isn't paused");
  stateManager.setStatus("active");
  stateManager.log({ level: "info", kind: "system", title: "Resumed" });
  return { ok: true };
}

export async function wildcard() {
  const status = stateManager.getState()?.status;
  if (status !== "active" && status !== "paused") throw new ApiError(409, "Start the night first");
  try {
    return { ok: true, ...(await fireWildcard()) };
  } catch (err) {
    throw new ApiError(409, (err as Error).message);
  }
}

export function setAutoAdvance(body: { enabled?: boolean }) {
  const state = stateManager.requireState();
  state.autoAdvance = !!body.enabled;
  stateManager.log({ level: "info", kind: "system", title: state.autoAdvance ? "Auto-advance on" : "Auto-advance off" });
  stateManager.commit();
  return { ok: true, autoAdvance: state.autoAdvance };
}

export function reset() {
  stateManager.clearSession();
  return { ok: true };
}

/** Puts the join QR code back on the TV, e.g. for a guest who arrives late. */
export function showJoin() {
  const state = stateManager.requireState();
  if (state.status === "setup") throw new ApiError(409, "The TV already shows the join code until the night starts");
  stateManager.setScreen({ type: "join", title: "הצטרפו לחקירה", body: "סרקו את הקוד והקלידו את הקוד הסודי מההזמנה" });
  return { ok: true };
}

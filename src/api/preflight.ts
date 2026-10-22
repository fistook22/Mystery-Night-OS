import fs from "fs";
import path from "path";
import { stateManager } from "../services/state";
import { loadScenario } from "../services/scenario";
import { isClaudeConfigured } from "../services/claude";
import { isTwilioConfigured } from "../services/twilio";
import { guestBaseUrl } from "./util";

type Level = "ok" | "warn" | "fail";
interface Check { id: string; group: string; label: string; level: Level; detail: string }

const PORT = parseInt(process.env.PORT ?? "3000", 10);

/** Everything that could go wrong on the night, checked in one place. */
export async function runPreflight(): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (group: string, id: string, label: string, level: Level, detail: string) => checks.push({ id, group, label, level, detail });

  // ── Setup ──
  const base = guestBaseUrl(PORT);
  add("Setup", "address", "Guests can reach their pages", base ? "ok" : "fail",
    base
      ? `Phones on your Wi-Fi open ${base}. Guests must be on the same Wi-Fi as this laptop.`
      : "This laptop isn't on a network. Connect it to the home Wi-Fi.");

  add("Setup", "claude", "Claude (AI writing)", isClaudeConfigured() ? "ok" : "warn",
    isClaudeConfigured() ? "Personal character files and wildcard twists are written by Claude." : "No ANTHROPIC_API_KEY. Character files use the scenario text, and wildcards use 3 built-in twists.");

  add("Setup", "twilio", "Voice calls", "ok",
    isTwilioConfigured() ? "Twilio connected: call events ring the guest's phone." : "Off. Call scripts arrive as a private message instead.");

  try {
    const dir = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    add("Setup", "storage", "Saving progress", "ok", "The night survives a restart.");
  } catch (err) {
    add("Setup", "storage", "Saving progress", "fail", `Can't write the data folder: ${(err as Error).message}`);
  }

  // ── This night ──
  const state = stateManager.getState();
  if (!state) {
    add("Night", "session", "Guest list", "fail", "Set up the night: choose a scenario and save the guest list.");
    return checks;
  }
  const scenario = loadScenario(state.scenarioId);
  const n = state.guests.length;
  add("Night", "players", "Number of guests", n >= scenario.minPlayers && n <= scenario.maxPlayers ? "ok" : "warn",
    `${n} guests; this scenario is written for ${scenario.minPlayers}–${scenario.maxPlayers}.`);

  const murderer = scenario.characters.find((c) => c.id === scenario.resolution.murderer);
  const murdererPlayed = state.guests.some((g) => g.characterId === scenario.resolution.murderer);
  add("Night", "murderer", "The murderer is played", murdererPlayed ? "ok" : "fail",
    murdererPlayed ? "Someone at the table is the murderer (no spoilers here)." : `Nobody plays ${murderer?.name}, the murderer. The reveal won't make sense.`);

  const missingChars = scenario.timeline
    .flatMap((e) => [...(e.buzzEvents ?? []).map((b) => b.characterId), ...(e.callEvent ? [e.callEvent.characterId] : [])])
    .filter((id, i, all) => all.indexOf(id) === i && !state.guests.some((g) => g.characterId === id));
  if (missingChars.length) {
    const names = missingChars.map((id) => scenario.characters.find((c) => c.id === id)?.name ?? id).join(", ");
    add("Night", "clues", "Private clues have a reader", "warn", `Nobody plays ${names}, so their private clues won't be sent.`);
  }

  const invited = state.guests.filter((g) => g.inviteStatus !== "not_sent").length;
  add("Night", "invited", "Invites sent", invited === n ? "ok" : "warn", `${invited} of ${n} invited.`);

  const confirmed = state.guests.filter((g) => g.inviteStatus === "confirmed").length;
  add("Night", "confirmed", "Guests confirmed", confirmed === n ? "ok" : "warn", `${confirmed} of ${n} marked as coming.`);

  const briefed = state.guests.filter((g) => g.briefingSent).length;
  add("Night", "briefed", "Character files sent", briefed === n ? "ok" : "warn", `${briefed} of ${n} sent.`);

  const online = new Set(stateManager.onlineGuests());
  const offline = state.guests.filter((g) => !online.has(g.token)).map((g) => g.guestName);
  add("Night", "pages", "Private pages open", offline.length ? "warn" : "ok",
    offline.length
      ? `Not open yet: ${offline.join(", ")}. When guests arrive, they scan the QR code on the TV and type their code.`
      : "Every guest has their private page open.");

  add("Night", "wildcards", "Wildcard twists ready", state.wildcardPool.length ? "ok" : "warn",
    state.wildcardPool.length ? `${state.wildcardPool.length} ready.` : "None prepared yet. They'll be written live when pressed.");

  return checks;
}

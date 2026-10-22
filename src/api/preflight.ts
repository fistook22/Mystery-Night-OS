import fs from "fs";
import path from "path";
import { stateManager } from "../services/state";
import { loadScenario } from "../services/scenario";
import { request } from "../services/http";
import { isClaudeConfigured } from "../services/claude";
import { businessNumber, inviteTemplateName, isWhatsAppConfigured } from "../services/whatsapp";
import { isTwilioConfigured } from "../services/twilio";
import { windowOpen } from "../services/messaging";
import { publicUrl } from "./util";

type Level = "ok" | "warn" | "fail";
interface Check { id: string; group: string; label: string; level: Level; detail: string }

/** Everything that could go wrong on the night, checked in one place. */
export async function runPreflight(): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (group: string, id: string, label: string, level: Level, detail: string) => checks.push({ id, group, label, level, detail });

  // ── Services ──
  add("Services", "claude", "Claude (AI writing)", isClaudeConfigured() ? "ok" : "warn",
    isClaudeConfigured() ? "Personal briefings and wildcard twists are generated." : "No ANTHROPIC_API_KEY. Briefings use the scenario text and wildcards use 3 built-in twists.");

  if (!isWhatsAppConfigured()) {
    add("Services", "whatsapp", "WhatsApp", "warn", "Not configured: messages appear only on each guest's private page. Fine for a test, not for the real night.");
  } else {
    try {
      const info = (await request(
        `https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION ?? "v21.0"}/${process.env.WHATSAPP_PHONE_ID}?fields=display_phone_number,verified_name`,
        { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` }, timeoutMs: 8000 }
      )) as { display_phone_number?: string; verified_name?: string };
      add("Services", "whatsapp", "WhatsApp", "ok", `Connected as ${info.verified_name ?? "?"} (${info.display_phone_number ?? "?"}).`);
    } catch (err) {
      add("Services", "whatsapp", "WhatsApp", "fail", (err as Error).message);
    }
    add("Services", "template", "Invite template", inviteTemplateName() ? "ok" : "warn",
      inviteTemplateName() ? `Using "${inviteTemplateName()}".` : "No approved template. Send each guest their invite from your own WhatsApp (Copy invite).");
    add("Services", "join", "Join links", businessNumber() ? "ok" : "warn",
      businessNumber() ? "Guests can tap a link to message the game number." : "Set WHATSAPP_DISPLAY_NUMBER so invites include a tap-to-join link.");
    add("Services", "verify", "Webhook verify token", process.env.WHATSAPP_VERIFY_TOKEN ? "ok" : "fail",
      process.env.WHATSAPP_VERIFY_TOKEN ? "Set." : "Set WHATSAPP_VERIFY_TOKEN, or Meta can't connect the webhook and guest replies are lost.");
  }

  const pub = publicUrl();
  if (!pub) {
    add("Services", "public", "Public address", isWhatsAppConfigured() ? "fail" : "warn",
      "PUBLIC_URL isn't set. WhatsApp replies can't reach this laptop, and guest page links only work on your Wi-Fi.");
  } else {
    try {
      await request(`${pub}/api/health`, { timeoutMs: 8000 });
      add("Services", "public", "Public address", "ok", `${pub} reaches this server.`);
    } catch (err) {
      add("Services", "public", "Public address", "fail", `${pub} doesn't reach this server: ${(err as Error).message}. Is the tunnel running?`);
    }
  }

  add("Services", "twilio", "Voice calls", isTwilioConfigured() ? "ok" : "warn",
    isTwilioConfigured() ? "Twilio connected." : "Not configured. The call script is sent as a private message instead.");

  try {
    const dir = process.env.DATA_DIR ?? path.join(process.cwd(), "data");
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    add("Services", "storage", "Saving progress", "ok", "The night survives a restart.");
  } catch (err) {
    add("Services", "storage", "Saving progress", "fail", `Can't write the data folder: ${(err as Error).message}`);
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

  const confirmed = state.guests.filter((g) => g.inviteStatus === "confirmed").length;
  add("Night", "confirmed", "Guests confirmed", confirmed === n ? "ok" : "warn", `${confirmed} of ${n} replied yes.`);

  const briefed = state.guests.filter((g) => g.briefingSent).length;
  add("Night", "briefed", "Character files sent", briefed === n ? "ok" : "warn", `${briefed} of ${n} have their character file.`);

  if (isWhatsAppConfigured()) {
    const closed = state.guests.filter((g) => !windowOpen(g)).map((g) => g.guestName);
    add("Night", "window", "WhatsApp can reach everyone", closed.length ? "warn" : "ok",
      closed.length
        ? `No message from ${closed.join(", ")} in the last 24h, so private clues to them will fail. On the night, ask everyone to tap their join link once.`
        : "Every guest messaged in the last 24h.");
  }

  add("Night", "wildcards", "Wildcard twists ready", state.wildcardPool.length ? "ok" : "warn",
    state.wildcardPool.length ? `${state.wildcardPool.length} ready.` : "None prepared yet. They'll be written live when pressed.");

  return checks;
}

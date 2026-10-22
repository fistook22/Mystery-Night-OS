/**
 * Plays a whole night against a real server in mock mode (no WhatsApp, Twilio
 * or Claude credentials) for every scenario, and fails on the first problem.
 *
 *   npm test
 */
import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import assert from "assert/strict";

const ROOT = path.join(__dirname, "..");
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://localhost:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "mno-test-"));
const PIN = "4321";

let server: ChildProcess | null = null;
let serverLog = "";

async function startServer(extraEnv: Record<string, string> = {}) {
  // Empty strings override anything in a local .env, forcing mock mode
  const env = {
    PATH: process.env.PATH ?? "",
    PORT: String(PORT),
    DATA_DIR,
    ANTHROPIC_API_KEY: "",
    TWILIO_ACCOUNT_SID: "",
    PUBLIC_URL: "",
    HOST_PIN: PIN,
    ...extraEnv,
  };
  server = spawn(process.execPath, ["-r", "ts-node/register", "src/server.ts"], { cwd: ROOT, env });
  server.stdout!.on("data", (d) => (serverLog += d));
  server.stderr!.on("data", (d) => (serverLog += d));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("Server did not start");
}

async function stopServer() {
  if (!server) return;
  const exited = new Promise((r) => server!.once("exit", r));
  server.kill("SIGTERM");
  await exited;
  server = null;
}

async function api(pathname: string, body?: unknown, pin = PIN): Promise<any> {
  const res = await fetch(BASE + pathname, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", "x-host-pin": pin },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Object.assign(new Error(`${pathname} → ${res.status}: ${data?.error}`), { status: res.status });
  return data;
}

/** Collects messages from an SSE stream in the background. */
function listen(query: string) {
  const messages: Array<{ type: string; payload: any }> = [];
  const controller = new AbortController();
  (async () => {
    const res = await fetch(`${BASE}/api/events?${query}`, { signal: controller.signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const line = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (line) messages.push(JSON.parse(line.slice(6)));
      }
    }
  })().catch(() => {});
  return { messages, close: () => controller.abort() };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error(`Timed out waiting for: ${what}`);
    await wait(100);
  }
}

async function playScenario(id: string) {
  console.log(`\n▶ ${id}`);
  const scenario = await api(`/api/scenarios/${id}`);
  const murderer = scenario.resolution.murderer;
  // Minimum players, always including the murderer
  const chars = [murderer, ...scenario.characters.map((c: any) => c.id).filter((c: string) => c !== murderer)].slice(0, scenario.minPlayers);
  const guests = chars.map((characterId: string, i: number) => ({
    guestName: `Guest ${i + 1}`,
    characterId,
    phone: i % 2 ? `+972 50-000-00${10 + i}` : `050-000-00${10 + i}`, // mixed formats on purpose
  }));

  // Validation catches a duplicate character
  await assert.rejects(api("/api/host/setup", { scenarioId: id, guests: [guests[0], guests[0]] }), /already taken|used twice/);

  let state = await api("/api/host/setup", { scenarioId: id, guests, hostPhone: "0500000099" });
  assert.equal(state.status, "setup");
  assert.equal(state.guests.length, guests.length);
  assert.ok(state.guests.every((g: any) => /^972\d{9}$/.test(g.phone)), "phones are normalized");
  const [g1, g2] = state.guests;

  // Saving the same list again keeps tokens
  state = await api("/api/host/setup", { scenarioId: id, guests, hostPhone: "0500000099" });
  assert.equal(state.guests[0].token, g1.token);

  // Invites carry the join code and open the host's WhatsApp
  assert.ok(state.guests.every((g: any) => /^\d{4}$/.test(g.code) && g.inviteText.includes(g.code)), "every invite has a 4-digit code");
  assert.equal(new Set(state.guests.map((g: any) => g.code)).size, state.guests.length, "codes are unique");

  // The host records what they sent and who is coming
  await api("/api/host/mark", { token: g1.token, inviteStatus: "sent" });
  await api("/api/host/mark", { token: g1.token, inviteStatus: "confirmed" });
  await api("/api/host/mark", { token: g1.token, inviteStatus: "sent" }); // reopening the invite keeps the RSVP
  await api("/api/host/mark", { token: g2.token, inviteStatus: "declined" });
  state = await api("/api/state");
  assert.equal(state.guests[0].inviteStatus, "confirmed");
  assert.equal(state.guests[1].inviteStatus, "declined");

  // Character files are written onto each guest's page, ready to send
  await api("/api/host/brief", {});
  state = await api("/api/state");
  assert.ok(state.guests.every((g: any) => g.briefingReady), "every character file is written");
  const briefing = state.guests[2].inbox.find((m: any) => m.kind === "briefing");
  assert.ok(briefing?.text.includes(scenario.characters.find((c: any) => c.id === state.guests[2].characterId).name));
  await api("/api/host/brief", { token: g1.token }); // rewriting replaces, never duplicates
  state = await api("/api/state");
  assert.equal(state.guests[0].inbox.filter((m: any) => m.kind === "briefing").length, 1);

  // Joining with the code from the invite
  await assert.rejects(api("/api/join", { code: "0000" }), /404/);
  const joined = await api("/api/join", { code: g1.code });
  assert.equal(joined.token, g1.token);
  const qr = await fetch(`${BASE}/api/join-qr.svg`);
  assert.ok(qr.ok && (await qr.text()).startsWith("<svg"), "QR code for the TV");

  const preflight = await api("/api/preflight");
  assert.ok(Array.isArray(preflight) && preflight.length > 3);
  assert.equal(preflight.find((c: any) => c.id === "murderer").level, "ok");

  // Guest page shows only that guest's data
  const page = await api(`/api/guest/${g1.token}`);
  assert.equal(page.guestName, "Guest 1");
  assert.ok(!JSON.stringify(page).includes(scenario.resolution.revealScript), "no spoilers on the guest page");
  assert.ok(!JSON.stringify(page).includes(g2.token), "no other guest's data on the page");

  const screen = listen("role=screen");
  const guestStream = listen(`role=guest&token=${g1.token}`);
  await wait(300);
  assert.ok((await api("/api/state")).online.includes(g1.token), "host sees the guest's page is open");

  await api("/api/host/start", {});
  state = await api("/api/state");
  assert.equal(state.status, "active");
  assert.equal(state.currentEventIndex, 0);

  await api("/api/host/pause", {});
  await assert.rejects(api("/api/host/next", {}), /Resume/);
  await api("/api/host/resume", {});

  const wild = await api("/api/host/wildcard", {});
  assert.ok(wild.title && wild.body, "wildcard works without Claude");

  // Double-tapping Next fires one event, not two
  const before = (await api("/api/state")).currentEventIndex;
  const results = await Promise.allSettled([api("/api/host/next", { fromIndex: before }), api("/api/host/next", { fromIndex: before })]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, "only one Next goes through");
  assert.equal((await api("/api/state")).currentEventIndex, before + 1);

  for (let i = 0; i < scenario.timeline.length; i++) {
    state = await api("/api/state");
    if (state.status === "ended") break;
    await api("/api/host/next", {});
  }
  state = await api("/api/state");
  assert.equal(state.status, "ended");
  assert.equal(state.completedEventIds.length, scenario.timeline.length);

  const murdererName = scenario.characters.find((c: any) => c.id === murderer).name;
  const reveal = await waitFor("reveal on the TV", () => screen.messages.find((m) => m.type === "screen_update" && m.payload?.type === "reveal"));
  assert.equal(reveal.payload.suspect, murdererName);
  assert.ok(state.guests.every((g: any) => g.inbox.some((m: any) => m.kind === "reveal" && m.text.includes(murdererName))), "everyone got the solution");

  // Every scripted private clue reached its guest's page
  const buzzCount = scenario.timeline.flatMap((e: any) => e.buzzEvents ?? []).filter((b: any) => chars.includes(b.characterId)).length;
  const delivered = state.guests.reduce((n: number, g: any) => n + g.inbox.filter((m: any) => m.kind === "buzz").length, 0);
  assert.ok(delivered >= buzzCount, `private clues delivered (${delivered}/${buzzCount})`);
  assert.ok(guestStream.messages.some((m) => m.type === "inbox" && m.payload.kind === "reveal"), "guest page received the reveal live");
  if (buzzCount) assert.ok(screen.messages.some((m) => m.type === "nudge"), "the TV nudges guests who got a secret message");

  // The screen never saw phone numbers
  assert.ok(!JSON.stringify(screen.messages).includes(g2.phone), "no phone numbers on the TV stream");
  screen.close();
  guestStream.close();

  const errors = state.activity.filter((a: any) => a.level === "error");
  assert.equal(errors.length, 0, `no errors in the activity feed: ${JSON.stringify(errors)}`);
  console.log(`  ✓ setup, invites, join codes, briefings, ${scenario.timeline.length} events, wildcard, reveal (${murdererName})`);
  return state.sessionId as string;
}

async function main() {
  await startServer();
  try {
    await assert.rejects(api("/api/state", undefined, "wrong"), (e: any) => e.status === 401);
    console.log("✓ host PIN is enforced");

    const ids = (await api("/api/scenarios")).map((s: any) => s.id);
    assert.ok(ids.length >= 2, "scenarios load");

    let lastSession = "";
    for (const id of ids) {
      await api("/api/host/reset", {});
      lastSession = await playScenario(id);
    }

    // A restart mid-night keeps everything
    await stopServer();
    await startServer();
    const restored = await api("/api/state");
    assert.equal(restored.sessionId, lastSession);
    assert.equal(restored.status, "ended");
    console.log("✓ state survives a server restart");

    // A TV that reconnects gets the current screen back
    const tv = listen("role=screen");
    await waitFor("screen replay on reconnect", () => tv.messages.find((m) => m.type === "screen_update" && m.payload?.type === "reveal"));
    tv.close();
    console.log("✓ TV gets the current screen when it reconnects");

    await api("/api/host/reset", {});
    assert.equal(await api("/api/state"), null);
    console.log("\nAll good: a full night runs end to end.");
  } finally {
    await stopServer();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`\n✖ ${err.stack ?? err}`);
  console.error("\n── server log ──\n" + serverLog.split("\n").slice(-40).join("\n"));
  stopServer().finally(() => process.exit(1));
});

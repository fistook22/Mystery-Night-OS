import type { Scenario, ScreenEvent, TimelineEvent } from "../types";
import { stateManager } from "./state";
import { isRevealEvent, loadScenario } from "./scenario";
import { buzzText, revealText } from "./texts";
import { initiateCall, isTwilioConfigured } from "./twilio";
import { fallbackWildcard, generateWildcards } from "./claude";
import { deliver } from "./messaging";

const WILDCARD_POOL_SIZE = 4;

// One event at a time: a double-tap on Next must not fire two events
let busy = false;

async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  if (busy) throw new Error("Still sending the previous event, try again in a moment");
  busy = true;
  try {
    return await fn();
  } finally {
    busy = false;
  }
}

/** Fires the next timeline event. Used by the Next button, Start, and auto-advance. */
export function advance(): Promise<{ event: TimelineEvent; index: number; total: number }> {
  return exclusive(async () => {
    const state = stateManager.requireState();
    const scenario = loadScenario(state.scenarioId);
    const index = state.currentEventIndex + 1;
    if (index >= scenario.timeline.length) throw new Error("No more events in the timeline");
    stateManager.advanceEvent();
    const event = scenario.timeline[index];
    await fireEvent(scenario, event);
    return { event, index, total: scenario.timeline.length };
  });
}

async function fireEvent(scenario: Scenario, event: TimelineEvent): Promise<void> {
  const state = stateManager.requireState();
  const reveal = isRevealEvent(scenario, event);
  stateManager.log({ level: "info", kind: "screen", title: `Event: ${event.label}` });

  if (reveal) {
    const murderer = scenario.characters.find((c) => c.id === scenario.resolution.murderer);
    const screen: ScreenEvent = {
      type: "reveal",
      title: event.screenEvent?.title ?? "והרוצח הוא...",
      suspect: murderer?.name ?? scenario.resolution.murderer,
      sub: murderer?.role,
      body: scenario.resolution.revealScript,
    };
    stateManager.setScreen(screen);
    stateManager.emit("host", "event_fired", { eventId: event.id, label: event.label, screenEvent: screen });
    const text = revealText(scenario, screen.suspect!);
    for (const g of state.guests) deliver(g, "reveal", text);
    stateManager.markEventCompleted(event.id);
    stateManager.setStatus("ended");
    return;
  }

  if (event.screenEvent) {
    stateManager.setScreen(event.screenEvent);
    stateManager.emit("host", "event_fired", { eventId: event.id, label: event.label, screenEvent: event.screenEvent });
  }

  for (const buzz of event.buzzEvents ?? []) {
    const guest = state.guests.find((g) => g.characterId === buzz.characterId);
    if (!guest) {
      stateManager.log({ level: "warn", kind: "buzz", title: `No guest plays ${buzz.characterId}`, detail: "Private message skipped" });
      continue;
    }
    const text = buzzText(buzz.message);
    deliver(guest, "buzz", text);
    stateManager.log({ level: "info", kind: "buzz", title: `Private message → ${guest.guestName}`, detail: buzz.message, token: guest.token, text });
  }

  const call = (async () => {
    if (!event.callEvent) return;
    const { callerName, script, characterId } = event.callEvent;
    const guest = state.guests.find((g) => g.characterId === characterId);
    if (!guest) {
      stateManager.log({ level: "warn", kind: "call", title: `No guest plays ${characterId}`, detail: "Call skipped" });
      return;
    }
    const asMessage = (reason: string) => {
      const text = buzzText(`📞 ${callerName}:\n${script}`);
      deliver(guest, "buzz", text);
      stateManager.log({ level: reason ? "warn" : "info", kind: "call", title: `Call script sent to ${guest.guestName}'s page`, detail: reason || script, token: guest.token, text });
    };
    if (!isTwilioConfigured()) return asMessage("");
    stateManager.emit("screen", "call", { callerName, guestName: guest.guestName });
    try {
      await initiateCall(guest.phone, script);
      stateManager.log({ level: "info", kind: "call", title: `Calling ${guest.guestName}`, detail: callerName });
    } catch (err) {
      asMessage(`The call failed: ${(err as Error).message}`);
    }
  })();

  await call;
  stateManager.markEventCompleted(event.id);
}

/** Shows a plot twist on the TV, from the pre-generated pool when possible. */
export function fireWildcard(): Promise<{ title: string; body: string }> {
  return exclusive(async () => {
    const state = stateManager.requireState();
    const scenario = loadScenario(state.scenarioId);
    let twist = state.wildcardPool.shift();
    if (!twist) {
      try {
        const label = scenario.timeline[state.currentEventIndex]?.label;
        const fresh = await generateWildcards(scenario, 3, label);
        twist = fresh.shift()!;
        state.wildcardPool.push(...fresh);
      } catch (err) {
        stateManager.log({ level: "warn", kind: "wildcard", title: "Used a built-in twist", detail: (err as Error).message });
        twist = fallbackWildcard(state.wildcardCount);
      }
    }
    state.wildcardCount++;
    const screen: ScreenEvent = { type: "news", title: `⚡ ${twist.title}`, body: twist.body };
    stateManager.setScreen(screen);
    stateManager.emit("host", "event_fired", { eventId: `wildcard_${state.wildcardCount}`, label: "Wildcard", screenEvent: screen });
    stateManager.log({ level: "info", kind: "wildcard", title: twist.title, detail: twist.body });
    stateManager.commit();
    return twist;
  });
}

/** Tops up the wildcard pool in the background so the button is instant at the party. */
export async function prepareWildcards(): Promise<void> {
  const state = stateManager.getState();
  if (!state || state.wildcardPool.length >= WILDCARD_POOL_SIZE) return;
  try {
    const scenario = loadScenario(state.scenarioId);
    const fresh = await generateWildcards(scenario, WILDCARD_POOL_SIZE - state.wildcardPool.length);
    // The session may have been reset while we waited
    if (stateManager.getState()?.sessionId !== state.sessionId) return;
    state.wildcardPool.push(...fresh);
    stateManager.log({ level: "info", kind: "wildcard", title: `${fresh.length} wildcard twists ready` });
    stateManager.commit();
  } catch (err) {
    stateManager.log({ level: "warn", kind: "wildcard", title: "Could not prepare wildcards", detail: (err as Error).message });
  }
}

/**
 * Auto-advance: when enabled, fires the next event once the night clock passes
 * its triggerAfterMinutes. Events without a trigger always wait for the host.
 */
export function startAutoAdvance(): void {
  setInterval(() => {
    const state = stateManager.getState();
    if (!state || state.status !== "active" || !state.autoAdvance || busy) return;
    let next: TimelineEvent | undefined;
    try {
      next = loadScenario(state.scenarioId).timeline[state.currentEventIndex + 1];
    } catch {
      return;
    }
    if (next?.triggerAfterMinutes == null) return;
    if (stateManager.elapsedMs() >= next.triggerAfterMinutes * 60_000) {
      advance().catch((err) => stateManager.log({ level: "error", kind: "system", title: "Auto-advance failed", detail: err.message }));
    }
  }, 5000).unref();
}

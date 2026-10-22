import type { GuestAssignment, InboxMessage, Scenario } from "../types";
import { stateManager } from "./state";
import { personalizeBriefing } from "./claude";
import { briefingText } from "./texts";

/**
 * Puts a private message on the guest's page. Buzzes also flash a nudge on the
 * TV, since the guest's phone may be locked or in a pocket.
 */
export function deliver(guest: GuestAssignment, kind: InboxMessage["kind"], text: string): void {
  stateManager.addInbox(guest, { kind, text });
  if (kind === "buzz") stateManager.emit("screen", "nudge", { guestName: guest.guestName });
}

/** Writes the character file (personalized by Claude when available) and puts it on the guest's page. */
export async function prepareBriefing(guest: GuestAssignment, scenario: Scenario): Promise<void> {
  const character = scenario.characters.find((c) => c.id === guest.characterId)!;
  let opening = character.instructions;
  try {
    opening = await personalizeBriefing(character, guest.guestName, scenario);
  } catch (err) {
    stateManager.log({ level: "warn", kind: "system", title: `Used the standard briefing for ${guest.guestName}`, detail: (err as Error).message });
  }
  // Replace an earlier version rather than stacking files on the page
  guest.inbox = guest.inbox.filter((m) => m.kind !== "briefing");
  deliver(guest, "briefing", briefingText(character, opening));
  guest.briefingReady = true;
  stateManager.commit();
}

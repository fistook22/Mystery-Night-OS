import type { GuestAssignment, InboxMessage, Scenario } from "../types";
import { stateManager } from "./state";
import { personalizeBriefing } from "./claude";
import {
  briefingText, inviteTemplateName, inviteText, isWhatsAppConfigured, sendInviteTemplate, sendText,
} from "./whatsapp";

const WINDOW_MS = 24 * 60 * 60 * 1000;

/** WhatsApp only allows free-text messages within 24h of the guest's last message. */
export function windowOpen(guest: GuestAssignment): boolean {
  return !!guest.lastInboundAt && Date.now() - new Date(guest.lastInboundAt).getTime() < WINDOW_MS;
}

/**
 * Sends a private message to one guest. It always lands on the guest's private
 * page; WhatsApp is attempted on top. Never throws: failures go to the host feed.
 */
export async function deliver(guest: GuestAssignment, kind: InboxMessage["kind"], text: string): Promise<boolean> {
  let delivered: InboxMessage["delivered"] = "page";
  let ok = true;
  try {
    if (await sendText(guest.phone, text)) delivered = "whatsapp";
    guest.lastError = undefined;
  } catch (err) {
    ok = false;
    delivered = "failed";
    guest.lastError = (err as Error).message;
    stateManager.log({ level: "error", kind: "buzz", title: `WhatsApp to ${guest.guestName} failed`, detail: guest.lastError });
  }
  stateManager.addInbox(guest, { kind, text, delivered });
  return ok;
}

export async function inviteGuest(guest: GuestAssignment, scenario: Scenario): Promise<void> {
  const character = scenario.characters.find((c) => c.id === guest.characterId)!;
  const text = inviteText(guest.guestName, character, scenario);
  try {
    // Outside the 24h window only an approved template gets through
    const useTemplate = !!inviteTemplateName() && !windowOpen(guest);
    if (useTemplate) await sendInviteTemplate(guest.phone, [guest.guestName, character.name, scenario.title]);
    else await sendText(guest.phone, text);
    if (guest.inviteStatus === "not_sent" || guest.inviteStatus === "failed") guest.inviteStatus = "sent";
    guest.lastError = undefined;
    stateManager.addInbox(guest, { kind: "invite", text, delivered: isWhatsAppConfigured() ? "whatsapp" : "page" });
    stateManager.log({ level: "info", kind: "system", title: `Invite sent to ${guest.guestName}`, detail: useTemplate ? "template" : "text" });
  } catch (err) {
    guest.inviteStatus = "failed";
    guest.lastError = (err as Error).message;
    stateManager.log({ level: "error", kind: "system", title: `Invite to ${guest.guestName} failed`, detail: guest.lastError });
  }
  stateManager.commit();
}

export async function briefGuest(guest: GuestAssignment, scenario: Scenario): Promise<void> {
  const character = scenario.characters.find((c) => c.id === guest.characterId)!;
  let opening = character.instructions;
  try {
    opening = await personalizeBriefing(character, guest.guestName, scenario);
  } catch (err) {
    stateManager.log({ level: "warn", kind: "system", title: `Used the standard briefing for ${guest.guestName}`, detail: (err as Error).message });
  }
  const ok = await deliver(guest, "briefing", briefingText(character, opening));
  if (ok) guest.briefingSent = true;
  stateManager.log({
    level: ok ? "info" : "error",
    kind: "system",
    title: ok ? `Character file sent to ${guest.guestName}` : `Character file for ${guest.guestName} is on their page only`,
  });
  stateManager.commit();
}

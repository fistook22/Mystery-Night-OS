import type { IncomingMessage, ServerResponse } from "http";
import { stateManager } from "../services/state";
import { loadScenario } from "../services/scenario";
import { briefGuest } from "../services/messaging";
import { joinCodeFrom, parseInbound, sendText, verifySignature, verifyWebhook, type InboundMessage } from "../services/whatsapp";
import { json, readBody } from "./util";

const YES = /^(כן|yes|y|אישור|מאשר|מאשרת|👍)$/i;
const NO = /^(לא|no|n)$/i;

export function handleWhatsAppVerify(res: ServerResponse, url: URL): void {
  const result = verifyWebhook(
    url.searchParams.get("hub.mode") ?? "",
    url.searchParams.get("hub.verify_token") ?? "",
    url.searchParams.get("hub.challenge") ?? ""
  );
  if (result) {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(result);
  } else {
    json(res, 403, { error: "Forbidden" });
  }
}

export async function handleWhatsAppWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = await readBody(req);
  if (!verifySignature(raw, req.headers["x-hub-signature-256"] as string | undefined)) {
    json(res, 401, { error: "Bad signature" });
    return;
  }
  // Meta retries slow webhooks, so acknowledge first and process after
  json(res, 200, { ok: true });

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return;
  }
  logDeliveryFailures(body);
  for (const msg of parseInbound(body)) {
    await handleInbound(msg).catch((err) => console.error("[Webhook] Failed to handle message:", err));
  }
}

async function handleInbound({ from, text, profileName }: InboundMessage): Promise<void> {
  const state = stateManager.getState();
  const code = joinCodeFrom(text);
  const guest = (code && stateManager.findGuestByToken(code)) || stateManager.findGuestByPhone(from);

  if (!state || !guest) {
    stateManager.log({ level: "warn", kind: "inbound", title: `Message from an unknown number (${profileName ?? from})`, detail: text });
    return;
  }

  // The join code proves who it is even if the host typed the number differently
  if (code && guest.phone !== from) guest.phone = from;
  guest.lastInboundAt = new Date().toISOString();
  const trimmed = text.replace(/#[0-9a-f]{8}/i, "").replace(/[🕵️]/gu, "").trim();

  if (code || YES.test(trimmed)) {
    const firstTime = guest.inviteStatus !== "confirmed";
    guest.inviteStatus = "confirmed";
    stateManager.log({ level: "info", kind: "inbound", title: `${guest.guestName} is in`, detail: text });
    stateManager.commit();
    if (!guest.briefingSent && state.status === "setup") {
      await sendText(from, "✅ אושר! קובץ הדמות שלך בדרך. — M").catch(() => {});
      await briefGuest(guest, loadScenario(state.scenarioId));
    } else if (firstTime || code) {
      await sendText(from, "✅ מחובר/ת. הודעות פרטיות יגיעו לכאן במהלך הערב.").catch(() => {});
    }
    return;
  }

  if (NO.test(trimmed) && state.status === "setup") {
    guest.inviteStatus = "declined";
    stateManager.log({ level: "warn", kind: "inbound", title: `${guest.guestName} declined`, detail: text });
    stateManager.commit();
    await sendText(from, "מובן. לא נשלח הודעות נוספות.").catch(() => {});
    return;
  }

  stateManager.log({ level: "info", kind: "inbound", title: `${guest.guestName} wrote`, detail: text });
  stateManager.commit();
}

/** Meta reports undeliverable messages asynchronously, in status callbacks. */
function logDeliveryFailures(body: unknown): void {
  for (const entry of (body as any)?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const status of change?.value?.statuses ?? []) {
        if (status.status !== "failed") continue;
        const guest = stateManager.findGuestByPhone(status.recipient_id);
        const reason = status.errors?.[0]?.error_data?.details ?? status.errors?.[0]?.title ?? "unknown reason";
        if (guest) guest.lastError = reason;
        stateManager.log({ level: "error", kind: "buzz", title: `WhatsApp couldn't deliver to ${guest?.guestName ?? status.recipient_id}`, detail: reason });
      }
    }
  }
}

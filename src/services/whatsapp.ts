import { createHmac, timingSafeEqual } from "crypto";
import type { Character, Scenario } from "../types";
import { HttpError, request } from "./http";

const {
  WHATSAPP_TOKEN,
  WHATSAPP_PHONE_ID,
  WHATSAPP_VERIFY_TOKEN,
  WHATSAPP_APP_SECRET,
  WHATSAPP_DISPLAY_NUMBER,
  WHATSAPP_INVITE_TEMPLATE,
  WHATSAPP_TEMPLATE_LANG = "he",
  WHATSAPP_API_VERSION = "v21.0",
} = process.env;

export function isWhatsAppConfigured(): boolean {
  return !!(WHATSAPP_TOKEN && WHATSAPP_PHONE_ID);
}

export function inviteTemplateName(): string | undefined {
  return WHATSAPP_INVITE_TEMPLATE || undefined;
}

export function businessNumber(): string | undefined {
  return WHATSAPP_DISPLAY_NUMBER?.replace(/\D/g, "") || undefined;
}

/** Turns Meta's error codes into something the host can act on mid-party. */
function explain(err: unknown): Error {
  if (err instanceof HttpError) {
    const code = (err.body as any)?.error?.code;
    if (code === 131047) {
      return new Error("WhatsApp blocked it: the guest hasn't messaged in 24 hours. Ask them to tap their join link or send any message.");
    }
    if (code === 131030) return new Error("This number isn't on the allowed list of your WhatsApp test account.");
    if (code === 190) return new Error("The WhatsApp token expired or is invalid. Create a permanent token in Meta Business settings.");
    if (code === 132001) return new Error(`Template "${WHATSAPP_INVITE_TEMPLATE}" doesn't exist or isn't approved yet.`);
  }
  return err instanceof Error ? err : new Error(String(err));
}

async function post(payload: unknown): Promise<unknown> {
  try {
    return await request(`https://graph.facebook.com/${WHATSAPP_API_VERSION}/${WHATSAPP_PHONE_ID}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw explain(err);
  }
}

/** Returns false in mock mode (no credentials): the message is only logged. */
export async function sendText(to: string, body: string): Promise<boolean> {
  if (!isWhatsAppConfigured()) {
    console.log(`[WhatsApp MOCK] To: ${to}\n${body}\n`);
    return false;
  }
  await post({ messaging_product: "whatsapp", to, type: "text", text: { preview_url: false, body } });
  return true;
}

/** Template with positional body parameters: {{1}} guest name, {{2}} character, {{3}} night title. */
export async function sendInviteTemplate(to: string, params: string[]): Promise<boolean> {
  if (!isWhatsAppConfigured() || !WHATSAPP_INVITE_TEMPLATE) {
    console.log(`[WhatsApp MOCK Template] To: ${to} | ${WHATSAPP_INVITE_TEMPLATE ?? "(no template)"} | ${params.join(" | ")}`);
    return false;
  }
  await post({
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name: WHATSAPP_INVITE_TEMPLATE,
      language: { code: WHATSAPP_TEMPLATE_LANG },
      components: [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }],
    },
  });
  return true;
}

export function verifyWebhook(mode: string, token: string, challenge: string): string | null {
  return mode === "subscribe" && WHATSAPP_VERIFY_TOKEN && token === WHATSAPP_VERIFY_TOKEN ? challenge : null;
}

/** Checks Meta's X-Hub-Signature-256 header when WHATSAPP_APP_SECRET is set. */
export function verifySignature(rawBody: string, header: string | undefined): boolean {
  if (!WHATSAPP_APP_SECRET) return true;
  if (!header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", WHATSAPP_APP_SECRET).update(rawBody).digest("hex");
  const got = header.slice(7);
  return got.length === expected.length && timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

export interface InboundMessage {
  from: string;
  text: string;
  profileName?: string;
}

/** Extracts every user message from a webhook payload (text, button taps and list replies). */
export function parseInbound(body: unknown): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (const entry of (body as any)?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      const names = new Map<string, string>((value?.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]));
      for (const msg of value?.messages ?? []) {
        const text = msg.text?.body ?? msg.button?.text ?? msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title ?? "";
        out.push({ from: msg.from, text, profileName: names.get(msg.from) });
      }
    }
  }
  return out;
}

// ── Guest-facing text (Hebrew) ─────────────────────────────────────────────

/** wa.me link that opens WhatsApp with the guest's join code pre-filled. */
export function joinLink(token: string): string | undefined {
  const number = businessNumber();
  if (!number) return undefined;
  return `https://wa.me/${number}?text=${encodeURIComponent(`🕵️ אני בפנים #${token}`)}`;
}

export function joinCodeFrom(text: string): string | undefined {
  return text.match(/#([0-9a-f]{8})\b/i)?.[1]?.toLowerCase();
}

export function inviteText(guestName: string, character: Character, scenario: Scenario): string {
  return `🕵️ *${scenario.title}* — סודי בלבד

${guestName}, נבחרת לגלם את *${character.name}*, ${character.role}.

ענה/י *כן* כדי לאשר ולקבל את קובץ הדמות שלך. עד אז — אל תסמוך/י על אף אחד.`;
}

export function briefingText(character: Character, opening: string): string {
  return `📁 *קובץ הדמות שלך — סודי*

${opening}

*שם:* ${character.name}
*תפקיד:* ${character.role}

*המניע שלך (רק את/ה יודע/ת):*
${character.motive}

*האליבי שלך:*
${character.alibi}

*הסודות שלך:*
${character.secrets.map((s) => `• ${s}`).join("\n")}

*איך לשחק:*
${character.instructions}

---
אל תראה/י את ההודעה הזו לאף אחד. במהלך הערב יגיעו לכאן הודעות פרטיות — שימו לב לטלפון.`;
}

export function buzzText(message: string): string {
  return `🔔 *הודעה פרטית — לעיניך בלבד*\n\n${message}\n\n_מחק/י לאחר קריאה._`;
}

export function revealText(scenario: Scenario, murdererName: string): string {
  return `🎭 *התעלומה נפתרה*\n\nהרוצח/ת: *${murdererName}*\n\n${scenario.resolution.revealScript}\n\nתודה ששיחקתם! 🕵️`;
}

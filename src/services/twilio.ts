import { request } from "./http";
import { toE164 } from "./phone";

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_PHONE_NUMBER,
  // Google's Hebrew voice; Polly has none. See https://www.twilio.com/docs/voice/twiml/say/text-speech
  TWILIO_VOICE = "Google.he-IL-Standard-A",
  TWILIO_VOICE_LANGUAGE = "he-IL",
} = process.env;

export function isTwilioConfigured(): boolean {
  return !!(TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN && TWILIO_PHONE_NUMBER);
}

function escapeXml(text: string): string {
  return text.replace(/[<>&'"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c] ?? c));
}

/** Returns false in mock mode (no credentials): the call is only logged. */
export async function initiateCall(toPhone: string, script: string): Promise<boolean> {
  if (!isTwilioConfigured()) {
    console.log(`[Twilio MOCK] Calling ${toE164(toPhone)}\n${script}\n`);
    return false;
  }

  // Pause first so the guest has time to say "hello" before the voice starts
  const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Pause length="1"/>
  <Say voice="${TWILIO_VOICE}" language="${TWILIO_VOICE_LANGUAGE}">${escapeXml(script)}</Say>
</Response>`;

  const auth = Buffer.from(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`).toString("base64");
  await request(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Calls.json`, {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ To: toE164(toPhone), From: TWILIO_PHONE_NUMBER!, Twiml: twiml }).toString(),
  });
  return true;
}

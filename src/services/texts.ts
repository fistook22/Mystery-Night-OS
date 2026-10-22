// Guest-facing message texts (Hebrew). *bold* and _italic_ are WhatsApp formatting;
// the guest page and the TV strip the markers.
import type { Character, Scenario } from "../types";

export function inviteText(opts: {
  guestName: string;
  character: Character;
  scenario: Scenario;
  code: string;
  pageUrl?: string;
}): string {
  const { guestName, character, scenario, code, pageUrl } = opts;
  return `🕵️ *${scenario.title}*

${guestName}, הוזמנת לערב תעלומת רצח!
הדמות שלך: *${character.name}* — ${character.role}.

קובץ הדמות הסודי שלך יגיע בהודעה נפרדת. אל תספר/י לאף אחד מי את/ה 🤫

*הקוד הסודי שלך: ${code}*
בערב עצמו תסרקו את הקוד שעל מסך הטלוויזיה ותקלידו אותו — שם יגיעו אליכם הודעות פרטיות במהלך המשחק.${pageUrl ? `\n\nאו ישירות: ${pageUrl}` : ""}`;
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
אל תראה/י את ההודעה הזו לאף אחד. במהלך הערב יגיעו הודעות פרטיות לדף הסודי שלך — שימו לב לטלפון.`;
}

export function buzzText(message: string): string {
  return `🔔 *הודעה פרטית — לעיניך בלבד*\n\n${message}`;
}

export function revealText(scenario: Scenario, murdererName: string): string {
  return `🎭 *התעלומה נפתרה*\n\nהרוצח/ת: *${murdererName}*\n\n${scenario.resolution.revealScript}\n\nתודה ששיחקתם! 🕵️`;
}

/** Link that opens the host's own WhatsApp with a message to this number already written. */
export function whatsappLink(phone: string, text: string): string {
  return `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
}

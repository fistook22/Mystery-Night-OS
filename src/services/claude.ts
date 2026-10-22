import Anthropic from "@anthropic-ai/sdk";
import type { Character, Scenario } from "../types";

const MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";

let client: Anthropic | null = null;

export function isClaudeConfigured(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

function getClient(): Anthropic {
  if (!client) client = new Anthropic({ timeout: 45_000, maxRetries: 1 });
  return client;
}

/** Shared scene-setting so every prompt matches the scenario's language and tone. */
function scenarioSystem(scenario: Scenario, task: string): string {
  return `אתה כותב תוכן לערב תעלומת רצח חי בשם "${scenario.title}".
ז'אנר וטון: ${scenario.genre}.
תקציר: ${scenario.synopsis}

${task}

כתוב תמיד בעברית טבעית ושוטפת, בטון של הז'אנר. אל תחשוף מי הרוצח.`;
}

async function ask(system: string, prompt: string, extra: Partial<Anthropic.Beta.MessageCreateParamsNonStreaming> = {}) {
  const response = await getClient().beta.messages.create({
    model: MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low" },
    system,
    messages: [{ role: "user", content: prompt }],
    ...extra,
  });
  if (response.stop_reason === "refusal") throw new Error("Claude declined to write this text");
  const text = response.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  if (!text) throw new Error("Claude returned an empty response");
  return text;
}

/** A personal opening paragraph for the character file. Falls back to the scenario's own instructions. */
export async function personalizeBriefing(character: Character, guestName: string, scenario: Scenario): Promise<string> {
  if (!isClaudeConfigured()) return character.instructions;

  return ask(
    scenarioSystem(scenario, "המשימה: לכתוב פסקת פתיחה אישית לקובץ הדמות שאורח מקבל בוואטסאפ לפני הערב."),
    `כתוב לאורח/ת "${guestName}" שמגלם/ת את ${character.name} (${character.role}).

מניע: ${character.motive}
אליבי: ${character.alibi}
הוראות משחק: ${character.instructions}

עד 90 מילים. פנה ישירות לאורח, השתמש בשמו פעם אחת, ותן לו תחושה שהוא כבר בתוך הסיפור.
סיים בעצה מעשית אחת איך לשחק את הדמות. בלי כותרות, בלי אימוג'י בהתחלה.`
  );
}

export interface Wildcard {
  title: string;
  body: string;
}

const FALLBACK_WILDCARDS: Wildcard[] = [
  { title: "עדות חדשה הגיעה", body: "מישהו בחדר ראה יותר ממה שסיפר. לכל אחד יש דקה להסביר איפה היה בדיוק." },
  { title: "המשטרה מבקשת הצבעה", body: "כל אחד מצביע עכשיו על החשוד הכי מפוקפק בעיניו. מי שמקבל הכי הרבה קולות חייב לענות על שלוש שאלות." },
  { title: "פריט נעלם", body: "ראיה חשובה נעלמה מהשולחן ממש עכשיו. מי נגע בה אחרון?" },
];

/**
 * Generates several plot twists at once, ahead of the night, so the Wildcard
 * button never waits on the network during the party.
 */
export async function generateWildcards(scenario: Scenario, count: number, stageLabel?: string): Promise<Wildcard[]> {
  if (!isClaudeConfigured()) return FALLBACK_WILDCARDS.slice(0, count);

  const characters = scenario.characters.map((c) => `${c.name} (${c.role})`).join(", ");
  const text = await ask(
    scenarioSystem(scenario, "המשימה: לכתוב טוויסטים קצרים בעלילה שמוצגים על מסך הטלוויזיה כמבזק."),
    `כתוב ${count} טוויסטים שונים זה מזה.
דמויות: ${characters}.
${stageLabel ? `השלב הנוכחי בערב: ${stageLabel}.` : ""}
כל טוויסט: כותרת של עד 6 מילים, וגוף של עד 45 מילים שמטיל חשד חדש או נותן לשולחן משהו לדבר עליו.
אל תמציא ראיות שסותרות את הפתרון ואל תכריע מי הרוצח.`,
    {
      output_config: {
        effort: "low",
        format: {
          type: "json_schema",
          schema: {
            type: "object",
            properties: {
              wildcards: {
                type: "array",
                items: {
                  type: "object",
                  properties: { title: { type: "string" }, body: { type: "string" } },
                  required: ["title", "body"],
                  additionalProperties: false,
                },
              },
            },
            required: ["wildcards"],
            additionalProperties: false,
          },
        },
      },
    }
  );

  const parsed = JSON.parse(text) as { wildcards: Wildcard[] };
  const wildcards = parsed.wildcards.filter((w) => w.title && w.body);
  if (!wildcards.length) throw new Error("Claude returned no wildcards");
  return wildcards;
}

export function fallbackWildcard(index: number): Wildcard {
  return FALLBACK_WILDCARDS[index % FALLBACK_WILDCARDS.length];
}

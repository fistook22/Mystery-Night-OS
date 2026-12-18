import { normalizeForGuard, type Story } from '@mn/story';

// Output guard for anything an AI writes to guests (NPC replies, game master messages).
// The prompts already keep the solution away from every model; this is the second line:
// a deterministic filter that blocks text that would spoil the mystery before the finale.

/**
 * Words that, next to a culprit's name, read as an accusation. Matched as whole words (a
 * one-letter Hebrew prefix is allowed on the first word), never as substrings: "כיס" must
 * not match "כיסוי", and "לקח" alone is too common ("גל לקח כוס יין").
 */
const GUILT_TERMS = [
  'גנב',
  'גנבה',
  'גנבו',
  'הגנב',
  'הגנבת',
  'אשם',
  'אשמה',
  'האשם',
  'האשמה',
  'פושע',
  'ביים',
  'בימה',
  'לקח את הקלף',
  'לקחה את הקלף',
  'לקחת את הקלף',
  'החליף את הקלף',
  'הפעיל את ההאפלה',
  'עשה את זה',
  'עשתה את זה',
  'זה היה',
  'בלי ספק',
  'בכיס',
  'בכיס של',
  'thief',
  'guilty',
  'stole',
  'culprit',
  'did it',
  'swapped',
  'swap',
  'staged',
];

/** Hebrew one-letter prefixes (and, that, the, to, in, from, as) that may precede a name. */
const PREFIXES = 'ובהלמשכ';
const SHINGLE = 5;

export interface GuardInput {
  /** The story, already skinned for the session. */
  story: Story;
  text: string;
  /** Text the speaker may legitimately repeat (its own knowledge, released clues). */
  allowed?: string[];
  /** Extra text that must not be quoted (e.g. clues the table hasn't found). */
  forbidden?: string[];
}

export interface GuardResult {
  ok: boolean;
  reasons: string[];
}

const words = (t: string) =>
  normalizeForGuard(t)
    .split(/[^\p{L}\p{N}:]+/u)
    .filter(Boolean);

function shingles(t: string, n = SHINGLE): Set<string> {
  const w = words(t);
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return out;
}

const sameWord = (w: string, target: string, prefixOk: boolean) =>
  w === target ||
  (prefixOk && w.length === target.length + 1 && PREFIXES.includes(w[0]!) && w.slice(1) === target);

/** Whether a phrase occurs as whole words (a prefix allowed on its first word). */
function hasPhrase(ws: string[], phrase: string): boolean {
  const p = words(phrase);
  for (let i = 0; i + p.length <= ws.length; i++)
    if (p.every((t, j) => sameWord(ws[i + j]!, t, j === 0))) return true;
  return false;
}

/**
 * Names that identify one culprit: the id and the first name. Not surnames: they are shared
 * ("ברק" is Yoni's too) or ordinary words ("פרץ" also means "broke in").
 */
function culpritNames(story: Story, id: string): string[] {
  const first = story.characters.find((c) => c.id === id)?.name.split(/\s+/)[0];
  return [id, ...(first ? [first] : [])].filter((n) => n.length >= 2);
}

export function guardText({ story, text, allowed = [], forbidden = [] }: GuardInput): GuardResult {
  const reasons: string[] = [];
  const norm = normalizeForGuard(text);

  for (const p of story.solution.leakPhrases)
    if (norm.includes(normalizeForGuard(p))) reasons.push(`leak phrase "${p}"`);

  // Naming a culprit as guilty: a culprit's name and a guilt term in the same clause, so
  // "I don't know who the thief is, but Eitan looks nervous" passes. A name standing almost
  // alone ("איתן... הגנב", "ואיתן? גנב.") is read together with the next clause.
  const clauses = text
    .split(/[.!?\n…,;–—]+/)
    .map(words)
    .filter((c) => c.length);
  for (const id of story.solution.culprits) {
    const names = culpritNames(story, id);
    for (let i = 0; i < clauses.length; i++) {
      const clause = clauses[i]!;
      if (!names.some((n) => hasPhrase(clause, n))) continue;
      const scope = clause.length <= 2 && clauses[i + 1] ? [...clause, ...clauses[i + 1]!] : clause;
      const term = GUILT_TERMS.find((g) => hasPhrase(scope, g));
      if (term) {
        reasons.push(
          `names culprit "${story.characters.find((c) => c.id === id)?.name ?? id}" with "${term}"`,
        );
        break;
      }
    }
  }

  // Quoting the solution, a player's secret, or forbidden material verbatim (5-word runs).
  const ok = new Set<string>();
  for (const a of allowed) for (const s of shingles(a)) ok.add(s);
  const secret: [string, string][] = [
    ['solution', story.solution.explanation],
    ...story.characters.map((c): [string, string] => [`${c.id}'s secret`, c.secret]),
    ...forbidden.map((f, i): [string, string] => [`forbidden text #${i + 1}`, f]),
  ];
  const mine = shingles(text);
  for (const [label, body] of secret) {
    for (const s of shingles(body)) {
      if (mine.has(s) && !ok.has(s)) {
        reasons.push(`quotes ${label}: "${s}"`);
        break;
      }
    }
  }

  return { ok: reasons.length === 0, reasons };
}

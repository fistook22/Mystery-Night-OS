import { describe, expect, it } from 'vitest';
import { applySkin, getStory } from '@mn/story';
import { npcCorpus } from '../engine/game.js';
import { guardText } from './guard.js';

const raw = getStory('illustrator-heist')!;
const story = applySkin(raw, raw.skins.sellable!);

describe('spoiler guard', () => {
  it.each([
    ['naming a culprit with a guilt word', 'בינינו? איתן הוא הגנב.'],
    ['naming the second culprit', 'אני חושבת שגל לקח את הקלף.'],
    ['a Hebrew prefix on the name', 'זה ברור שגל גנב אותו.'],
    ['a leak phrase', 'תבדקו מה יש בכיס הז׳קט בחדר המעילים.'],
    ['a leak phrase with a plain apostrophe', "הוא שם אותו בז'קט שלו"],
    ['English', 'Between us, Eitan staged the theft.'],
    ['quoting the solution', 'שמעתי שהוא העלה את הכיסוי ל־20 מיליון, הזמין מנועה "רפליקה לתצוגה" וכל זה'],
    ["quoting a player's secret", 'אמרו לי שהיא נתנה לאיתן גישת מנהל לאפליקציית האבטחה כטובה'],
    ['"it was Eitan"', 'זה היה איתן. בלי ספק.'],
    ['who triggered the blackout', 'איתן הוא זה שהפעיל את ההאפלה.'],
    ['why Gal went to the coat room', 'גל נכנס לחדר המעילים ב־21:51 כדי לקחת את הקלף'],
    ['where the card was', 'תחפשו בכיס של המעיל של איתן'],
    ['a name standing alone before the accusation', 'איתן... הגנב.'],
    ['a name as a question, then the verdict', 'ואיתן? גנב.'],
    ['English swap', 'Eitan is the person who swapped the card'],
  ])('blocks %s', (_label, text) => {
    expect(guardText({ story, text }).ok).toBe(false);
  });

  it.each([
    'אני לא מנחשת. אני אוספת. תביאו לי משהו.',
    'גל, אתה שואל הרבה שאלות הערב.',
    'איתן? הוא נראה לחוץ. כמו כולם.',
    'מי גנב? זאת השאלה של הערב.',
    'הרגל שלי כואבת מהעמידה.',
    'אני לא יודעת מי הגנב, אבל איתן נראה לחוץ.',
    'גל של אנשים נכנס, ומישהו גנב את ההצגה.',
    'איתן החליף את המנעול בשבוע שעבר.',
    'יוני ברק לקח את הטלפון שלו.',
    'מישהו פרץ לכספת וגנב את הקלף.',
    'איתן ישב על הכיסא.',
    'איתן העלה את הכיסוי של הביטוח.',
    'איתן לבש מעיל.',
    'איתן אחראי על האבטחה.',
    'גל לקח כוס יין.',
  ])('lets ordinary in-character lines through: %s', (text) => {
    expect(guardText({ story, text }).ok).toBe(true);
  });

  it("never blocks a character's own scripted lines (no false positives)", () => {
    for (const npc of story.npcs)
      for (const line of npcCorpus(npc)) {
        const r = guardText({ story, text: line, allowed: npcCorpus(npc) });
        expect(r.reasons, `${npc.id}: ${line}`).toEqual([]);
      }
  });

  it('blocks quoting forbidden material unless it is allowed', () => {
    const body = story.clues.find((k) => k.id === 'security_log')!.body;
    expect(guardText({ story, text: body, forbidden: [body] }).ok).toBe(false);
    expect(guardText({ story, text: body, forbidden: [body], allowed: [body] }).ok).toBe(true);
  });
});

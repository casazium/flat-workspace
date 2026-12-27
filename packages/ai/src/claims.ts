/**
 * Whether an answer says it changed something (decision 0170). Models write "I added a row" without calling the tool
 * that would propose one. Read only where nothing was proposed, so it needn't be certain: said wrongly, it costs one
 * more try or a firmer note, both true either way. English only; an answer in another language keeps the plain note.
 */
const DONE = "added|created|renamed|updated|changed|edited|deleted|removed|moved|inserted|appended|replaced|proposed|saved|rewrote";
const THING = "rows?|pages?|databases?|tables?|titles?|columns?|propert(?:y|ies)|headings?|paragraphs?|sections?|lines?|entry|entries|records?|cells?|blocks?|proposals?|changes?";
/** Also said of an answer's own words ("I made a list"), so only of something that lives in the workspace. */
const LOOSE = "made|put|wrote|written|set";
const STRONG = "rows?|pages?|databases?|titles?";
const HOW = "(?:(?:also|now|just|already|then|successfully|since|gone ahead and|went ahead and) )*";
const I = "\\b(?:i|we)(?:'ve| have)? ";
const did = (verbs: string, things: string) => [
  // "I added a row"; "I've also updated it".
  new RegExp(`${I}${HOW}(?:${verbs})\\b(?=.*\\b(?:${things})\\b)`, "i"),
  // "I summed the column and added it as a row".
  new RegExp(`${I}(?!can|could|would|will|did|do|am|was)[a-z]+ .{0,150}?\\band ${HOW}(?:${verbs})\\b(?=.*\\b(?:${things})\\b)`, "i"),
  // "Done. Added a row"; "- Created the page".
  new RegExp(`^(?:[-•*✅✓ ]+)?${HOW}(?:${verbs}) (?:adding |creating )?(?:an? |the |your |this |it |that |new )+(?=.*\\b(?:${things})\\b)`, "i"),
];
const BY_ME = [...did(DONE, `${THING}|it|this|that|them|these`), ...did(LOOSE, STRONG)];
/** "A new row was added"; "the title has been changed". */
const WAS = new RegExp(`\\b(?:${THING}|it)\\b.{0,150}?\\b(?:has been|have been|was|were|is now|are now) ${HOW}(?:${DONE})\\b`, "i");
/** What is told of the workspace's past, not of this answer: "the page was updated by Ann on Friday". */
const PAST = /\b(?:by|ago|yesterday|last|since|every|when|after|before|earlier|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:19|20)\d\d|january|february|march|april|june|july|august|september|october|november|december)\b/i;
/** "I added up the rows"; "I added the incomes of all the rows". */
const SUMMED = /\badded\b(?=.*\b(?:up|together|of (?:all|each|every))\b)/i;
/** At most this much of an answer is read. */
const MOST = 20_000;

export function claimsChange(answer: string): boolean {
  const plain = answer
    .slice(0, MOST)
    .replace(/```[^]*?(?:```|$)/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u00a0\u2009\u202f]/g, " ")
    // A title may hold any words: "Friday", or "I added a page".
    .replace(/\[[^\]\n]{1,500}\]\([^)\s]{1,200}\)|\*\*[^*\n]{1,500}\*\*|[“"][^”"\n]{1,500}[”"]|`[^`\n]{1,500}`/g, "X");
  return plain
    .split(/[.!?:;](?=\s|$)|\n+/)
    .map((s) => s.trim().slice(0, 500))
    .some((s) => (!SUMMED.test(s) && BY_ME.some((r) => r.test(s))) || (WAS.test(s) && !PAST.test(s)));
}

/** A question to answer, with nothing in it to change: "What is the total income?" Anything unsure isn't one. */
const ASKS = /^(?:what|what's|which|who|whose|when|where|why|how)\b[^]*\?\s*$/i;
const CHANGES = /\b(?:add|creat|renam|updat|chang|edit|delet|remov|mov|insert|append|replac|propos|sav|writ|rewrit|mak|made|put|set|fix|turn|giv|need|should|could|would|can|please)(?:e|ed|es|s|ing|ting)?\b/i;
export const onlyAsks = (said: string): boolean => {
  const text = said.trim().replace(/[\u2018\u2019]/g, "'");
  return text.length <= 500 && ASKS.test(text) && !CHANGES.test(text);
};

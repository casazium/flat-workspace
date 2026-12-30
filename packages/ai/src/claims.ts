/**
 * Whether an answer says it changed something (decision 0170). Models write "I added a row" without calling the tool
 * that would propose one. Read only where nothing was proposed, so it needn't be certain: said wrongly, it costs one
 * more try or a firmer note, both true either way. English only; an answer in another language keeps the plain note.
 */
const DONE = "added|created|renamed|updated|changed|edited|deleted|removed|moved|inserted|appended|replaced|proposed|saved|rewrote";
const KEPT = "row|page|database|table|title|column|property|heading|paragraph|section|entry|record|cell|block|proposal";
export const THING = `(?:${KEPT}|line|change)s?|properties|entries`;
/** Also said of an answer's own words ("I made a list"), so only of something that lives in the workspace. */
const LOOSE = "made|put|wrote|written|set";
/** What a row holds, and what is done to it (decision 0189). */
const FIELD = "tasks?|priorit(?:y|ies)|status(?:es)?|owners?|due dates?";
const VALUED = "set|marked|updated|changed|modified";
const HOW = "(?:(?:also|now|just|already|then|successfully|since|gone ahead and|went ahead and) )*";
const IS = "(?:has been|have been|was|were|is now|are now)";
const any = (pattern: string) => new RegExp(pattern, "i");
const CLAIMS = [
  ...[[DONE, `${THING}|it|this|that|them|these`], [LOOSE, "rows?|pages?|databases?|titles?"]].flatMap(([verbs, things]) => [
    // "I added a row"; "I've also updated it".
    any(`\\bI(?:'ve| have)? ${HOW}(?:${verbs})\\b(?=.*\\b(?:${things})\\b)`),
    // "I summed the column and added it as a row".
    any(`\\bI(?:'ve| have)? (?!can|could|would|will|did|do|am|was)[a-z]+ .{0,150}?\\band ${HOW}(?:${verbs})\\b(?=.*\\b(?:${things})\\b)`),
    // "Created the page"; "Added Total Income row". In a list it may be of anything, as a changelog is.
    any(`^${HOW}(?:${verbs}) (?=(?:adding |creating )?(?:an?|the|your|this|it|that|new) .*\\b(?:${things})\\b|(?:\\S+ ){0,4}(?:${KEPT})\\b)`),
  ]),
  // "Row added"; "New row added to Customers".
  any(`^(?:the |new )*(?:${KEPT})s? (?:${DONE})\\b(?! (?:was|is|were|are)\\b)`),
  // "- Created a new page titled Recipes": in a list too, as it names what it made (decision 0189).
  any(`^(?:[-*+•]|\\d{1,2}[.)]) {1,2}${HOW}(?:created|added) (?:an?|the|your) (?:[^\\s,]+ ){0,4}?(?:page|database|row)s? (?:titled|called|named)\\b`),
  // "I updated the priority of every task to High"; "I've marked it as Done".
  any(`\\bI(?:'ve| have)? ${HOW}(?:${VALUED}) (?:the|all|every|each|its|their|this|that|your) (?:[^\\s,]+ ){0,2}?(?:${FIELD})\\b.* (?:to|as) `),
  any(`\\bI(?:'ve| have)? ${HOW}marked .{1,100}? as (?:done|complete|completed|finished)\\b`),
  // "I've proposed setting it to High": how each answer with a card is told to begin, whatever it is of (decision 0191).
  any(`\\bI(?:'ve| have) ${HOW}proposed\\b`),
];
const PASSIVE = [
  // "A new row was added"; "the title has been changed". Not "3 rows that were added".
  any(`\\b(?:${THING}|it)\\b(?!.{0,150}\\b(?:that|which) ${IS}).{0,150}?\\b${IS} ${HOW}(?:${DONE})\\b`),
  // "Total Income has been added to the database".
  any(`\\b${IS} ${HOW}(?:added|inserted|appended|saved|proposed) (?:to|as|in|into|for) (?=.*\\b(?:${THING})\\b)`),
];
/** "No row was added"; "nothing has been changed". */
const DENIED = any(`\\b(?:no|none|nothing|neither|never|not|without)\\b.*\\b${IS}\\b|\\b(?:${DONE}) (?:no|nothing)\\b|\\b(?:was|were|been) (?:not|never)\\b`);
/** What is told of the workspace's past, not of this answer: "updated by Ann", "on Friday", "created to track sales". */
const DAY = "(?:mon|tues|wednes|thurs|fri|satur|sun)day|january|february|march|april|may|june|july|august|september|october|november|december|(?:19|20)\\d\\d";
const PAST = any(`\\bby (?!me\\b)|\\b(?:ago|yesterday|every)\\b|\\blast (?:week|month|year|night|time|${DAY})\\b|\\b(?:on|in|since|during|until) (?:early |late |the )?(?:${DAY})\\b|\\b(?:created|made|written) to (?!the\\b|your\\b|this\\b|that\\b|an?\\b)`);
/** "I added the incomes of all the rows", which only makes a sum of them. */
const SUMMED = /\badded\b(?=.*\b(?:together|of (?:all|each|every))\b)/i;
const PLACED = any(`\\b(?:new|titled|called|named|as an?|to (?:the|your|that|this) (?:${KEPT}))\\b`);
/** At most this much of an answer is read. */
const MOST = 20_000;

/** An answer without its code, marks, links and quoted titles. */
function plainOf(answer: string): string {
  return answer
    .slice(0, MOST)
    .replace(/```[^]*?(?:```|$)/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u00a0\u2009\u202f]/g, " ")
    .replace(/\*\*|[✅✓✔\ufe0f]/g, "")
    // A title may hold any words: "Friday", or "I added a page".
    .replace(/\[[^\]\n]{1,500}\]\([^)\s]{1,200}\)|[“"][^”"\n]{1,500}[”"]|`[^`\n]{1,500}`/g, "X");
}
/** An answer's sentences and lines, each with the mark it ends on. */
export function wordsOf(answer: string): string[] {
  const parts = plainOf(answer).split(/([.!?](?=\s|$))|\n+/);
  const sentences: string[] = [];
  for (let i = 0; i < parts.length; i += 2) sentences.push(`${(parts[i] ?? "").trim().slice(0, 500)}${parts[i + 1] ?? ""}`);
  return sentences.filter((s) => /\p{L}/u.test(s));
}

export function claimsChange(answer: string): boolean {
  return plainOf(answer)
    .split(/[.!?:;](?=\s|$)|\n+/)
    // What would be so if something were done isn't done.
    .map((s) => s.trim().slice(0, 500).replace(/\badded up\b/gi, "summed").replace(/\b(tasks?) owned by\b/gi, "$1 of").replace(/\bof every (?=(?:task|row|entry|record)\b)/gi, "of each ").replace(/\b(?:if|unless|whether|once)\b.*$/i, ""))
    .some((s) => !DENIED.test(s) && !PAST.test(s) && !(SUMMED.test(s) && !PLACED.test(s)) && [...CLAIMS, ...PASSIVE].some((r) => r.test(s)));
}

/**
 * Whether what was asked for is a change chat has no tool for (decision 0173): how something looks, or a database's
 * columns, views, filters and sorts. Read only where nothing was proposed, to offer no second try that would come to the
 * same. Unsure, it isn't: "add a line about column widths" can be done.
 */
const START = "^(?:(?:can|could|would|will) you |please |now |then |and |also )*";
const PART = "(?:calculated |computed |formula |number |date |text |new |extra |second |third )*(?:columns?|propert(?:y|ies)|views?|filters?|formulas?)";
/** A word between "add a" and "column": not one that makes the column part of something else ("a page with columns"). */
const BETWEEN = "(?!(?:with|about|of|on|in|into|to|from|for|and|saying)\\b)[^\\s:,]+ ";
/** What ends the thing asked for: "add a property." and "add a property called City", not "add property tax". */
const ENDS = "(?=\\s*(?:$|[.!?;])| (?:to|from|in|called|named|by|after|before)\\b)";
const LOOKS = "(?:numbers?|figures?|text|columns?|headings?|cells?|values?|rows?|table)";
const BEYOND = [
  any(`${START}(?:left|right|cent(?:er|re))[- ]?(?:justif|align)`),
  any(`${START}(?:align|justify|cent(?:er|re)|(?:re)?colou?r|widen|resize|freeze) (?:${BETWEEN}){0,3}${LOOKS}(?=\\s*(?:$|[.!?;])| (?:to|on|in|left|right|red|green|blue|yellow|orange|grey|gray)\\b)`),
  any(`${START}(?:add|create|insert|remove|delete|hide|unhide|move|rename|turn on|turn off) (?:${BETWEEN}){0,3}${PART}${ENDS}`),
  any(`${START}(?:sort|filter|group) (?:the |this |my )?(?:table|database|rows|column|view)\\b`),
  any("\\b(?:numbers?|text|columns?|values?|cells?) (?:(?:to|on) the (?:right|left)|(?:right|left|cent(?:er|re))[- ]?(?:justified|aligned))\\s*[.!?]?$"),
];
/** A new table, which chat can make, whatever is said of its columns. */
const NEW_TABLE = any(`${START}(?:create|make|add|build) (?:${BETWEEN}){0,5}(?:tables?|databases?|lists?)\\b`);
export const beyondChat = (said: string): boolean => {
  const text = said.trim().replace(/[\u2018\u2019]/g, "'");
  return text.length <= 300 && !onlyAsks(text) && !NEW_TABLE.test(text) && !/\bpages?\b|\brows? (?:for|with|named|called)\b/i.test(text) && BEYOND.some((r) => r.test(text));
};

/** One question to answer, with nothing in it to change: "What is the total income?" Anything unsure isn't one. */
const ASKS = /^(?!(?:how|what) about\b|what if\b|why not\b)(?:what|what's|which|who|whose|when|where|why|how)\b(?:[^.!?\n]|[.](?=\S))*\?$/i;
const CHANGES = /\b(?:add|creat|renam|updat|chang|edit|delet|remov|mov|insert|append|replac|propos|sav|writ|rewrit|mak|made|put|set|fix|turn|giv|record|merg|need|should|could|would|can|please)(?:e|ed|es|s|ing|ting)?\b/i;
export const onlyAsks = (said: string): boolean => {
  const text = said.trim().replace(/[\u2018\u2019]/g, "'");
  return text.length <= 500 && ASKS.test(text) && !CHANGES.test(text);
};

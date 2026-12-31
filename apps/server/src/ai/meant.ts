import type { ToolCall, Turn, UserTurn } from "@workspace/ai";

/**
 * What a small model means by a call that would be refused for a slip (decision 0182): an id it copied wrong or cut
 * short, and "root" for the top of the workspace.
 */

/** An id of a page, a database or a row as this app makes them: 22 letters and digits drawn at random. */
const ID = /\bp_[\w-]{22}(?![\w-])/g;
const FIELDS = ["pageId", "databaseId", "rowId", "parentId"] as const;
/** This much of an id tells it from any other: 8 random characters after "p_". */
const ENOUGH = 10;

/** The ids in what the model was given: it can only have copied one of these. */
export function idsIn(turns: readonly Turn[]): Set<string> {
  const ids = new Set<string>();
  for (const turn of turns) for (const text of turn.role === "tool" ? turn.results.map((r) => r.content) : turn.role === "user" ? [turn.text] : [JSON.stringify(turn.calls ?? [])]) for (const [id] of text.matchAll(ID)) ids.add(id);
  return ids;
}

/** The one id it was given that begins as this does; the text itself where there is none, or more than one. */
export function mendedId(written: string, known: ReadonlySet<string>): string {
  const found = /p_[\w-]+/.exec(written)?.[0];
  if (found === undefined || found.length < ENOUGH || known.has(found)) return written;
  const start = found.slice(0, ENOUGH);
  const like = [...known].filter((id) => id.startsWith(start));
  return like.length === 1 ? like[0]! : written;
}

/** Words for the top of the workspace, which has no id. Few: "Workspace" or "Top" may be a page's title. */
export const namesTop = (parentId: unknown): boolean => typeof parentId === "string" && /^\s*(?:root|\/|0)\s*$/i.test(parentId);

/** The call with the ids it means. */
export function withIds(call: ToolCall, known: ReadonlySet<string>): ToolCall {
  if (typeof call.input !== "object" || call.input === null || Array.isArray(call.input)) return call;
  const input: Record<string, unknown> = { ...call.input };
  for (const field of FIELDS) if (typeof input[field] === "string") input[field] = mendedId(input[field], known);
  return { ...call, input };
}

/** The call for the top of the workspace, where it names that as a place. */
export function atTop(call: ToolCall): ToolCall {
  const { parentId, ...input } = (call.input ?? {}) as Record<string, unknown>;
  return namesTop(parentId) ? { ...call, input } : call;
}

/** Rows the model read, by name, where the list was whole and picked out by conditions. */
export type RowList = ReadonlyArray<{ id: string; title: string; cells: Record<string, unknown> }>;
/** A change it proposed to a row: what the cells will read. */
export type RowChange = { rowId: string; cells: ReadonlyArray<{ propertyId: string; name: string; shown: string }> };

/** "Set all of Omar's tasks", "all of them should be high": the change is of all. Not "mark two of them, and tell me all the others". */
const ALL_OF = "(?:all|every(?! (?:second|other|third|\\d))|everything|each (?:of|one|task|row))\\b";
const ALL = new RegExp(
  `\\b(?:set|mark|change|move|make|push|update|give|assign|put|raise|lower|switch|turn|postpone|bump|reassign|complete|finish|close)(?: (?!(?:and|then|tell|show|list|give|but)\\b)[^\\s,.;!?]+){0,8}? ${ALL_OF}|^\\W*${ALL_OF}[^.?!]{0,80} (?:should|must|needs? to) (?:be|become|have|go|move)\\b`,
  "i",
);
/** Some are left out on purpose. Not "all that are not started", which says which are meant. */
const BUT = /\b(?:except|excluding|but|besides|other than|apart from|leave|skip|unless|only (?:the|those|these))\b|[,;] ?(?:and )?not\b|\band not\b/i;
const shownAs = (value: unknown): string => (typeof value === "boolean" ? (value ? "Yes" : "No") : Array.isArray(value) ? value.join(", ") : String(value ?? ""));
/** Whether a row reads as a card shows it. Two people of one name are read with their ids, and two properties by theirs. */
const reads = (row: RowList[number], { propertyId, name, shown }: RowChange["cells"][number]): boolean => {
  const value = shownAs(row.cells[name] ?? row.cells[propertyId]);
  return value === shown || (shown !== "" && value.startsWith(`${shown} (`));
};

/**
 * The rows left out of a change that the person asked for of all of them. Only where two or more of one list were
 * changed, so that it is that list they meant; and not those that read so already.
 */
export function rowsLeft(said: string, lists: readonly RowList[], changes: readonly RowChange[]): RowList {
  const changed = new Set(changes.map((c) => c.rowId));
  if (changed.size < 2 || !ALL.test(said) || BUT.test(said)) return [];
  const list = lists.findLast((l) => [...changed].every((id) => l.some((r) => r.id === id)));
  if (list === undefined) return [];
  const cells = changes[0]!.cells;
  const alike = cells.length > 0 && changes.every((c) => JSON.stringify(c.cells) === JSON.stringify(cells));
  return list.filter((r) => !changed.has(r.id) && !(alike && cells.every((c) => reads(r, c))));
}

/** What the model is told, once in an answer, when it left rows out. The person never sees it. */
export const rowsLeftTurn = (left: RowList, most: number): UserTurn => ({
  role: "user",
  text: `(From the app, not the person: these rows were in the list you read, and have no card in this answer: ${left.slice(0, most).map((r) => `${JSON.stringify(r.title)} (${r.id})`).join(", ")}. Do the person's words ask for this change to them too? For each one that they do, call update_row now. Leave out any that doesn't fit what they asked for, and don't propose again what has a card.${left.length > most ? ` There are ${left.length - most} more, which don't fit in this answer: say so, and that they can ask for the rest next.` : ""} Then say in a sentence what you proposed. Write nothing about this note.)`,
});

/** Words that surely make a message English, in which the ones below are looked for. */
const ENGLISH = /\b(?:the|and|with|about|this|make|build|add|create|give|set up|an? (?:table|database|list|page|row|task))\b/i;
/** Ways of asking for more than one of the same: "both called Follow up", "three rows called Test". */
const DOUBLED = /\b(?:both|twice|again|another|same|identical|duplicates?|copy|copies|times|each|more|every|all (?:called|named|titled))\b|\b(?:two|three|four|five|six|seven|eight|nine|ten|\d+) (?:[\w-]+ ){0,3}(?:called|named|titled)\b/i;
/** Whether a message surely doesn't ask for two of the same (decision 0185). */
export const wantsOnce = (said: string): boolean => ENGLISH.test(said) && !DOUBLED.test(said);
/** Whether it may ask for something to fill in: a small model asked about that makes it again and again. */
export const wantsBlank = (said: string): boolean => /\b(?:blank|empty|nothing|templates?|outlines?|skeleton|placeholders?|form|(?:just|only)(?: the)? headings?|no (?:text|names?)|without (?:text|names?|a name)|unnamed|untitled)\b/i.test(said);
/** "One sentence", "just a line", "a short sentence". Not "a line" alone, which is as often a line of work, nor "a short page", which is more than a line. */
const ONE_LINER = /\b(?:one|1|single|(?:just|only) an?|an? (?:very )?(?:short|brief|simple|quick))(?:[ -](?:very )?(?:short|brief|simple|quick|single))?[ -](?:sentence|line|liner)\b(?! (?:items?|charts?|graphs?|managers?|breaks?)\b)/i;
/** The same words, asking for more: "more than one sentence", "not just a line", "one sentence isn't enough". */
const NOT_ONE_LINER = /(?<!\b(?:no|not) )\b(?:more|longer) than (?:just )?(?:one|1|an?)\b|\b(?:at least|not) (?:just |only )?(?:one|1|an?)\b|\b(?:every|each) single\b|\b(?:isn['’]t|is not|not) enough\b/i;
/** Or for one that is only a part of the page: "start with a one-line summary, then the goals". */
const PART_OF_IT = /\b(?:summar(?:y|ies)|intro(?:duction)?s?|overviews?|descriptions?|taglines?|then|followed by|(?:start|begin)(?:s|ning|ing)?|at the (?:top|end|bottom)|headings?|sections?|lists?|tables?|paragraphs?)\b/i;
/** Whether it asks for as little as one sentence or line (decision 0196). */
export const wantsShort = (said: string): boolean => ONE_LINER.test(said) && !NOT_ONE_LINER.test(said) && !PART_OF_IT.test(said);
/** How often a message has a name, as words of its own: "visits" doesn't name "Visit". */
export const timesNamed = (said: string, name: string): number => {
  const word = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return word === "" ? 0 : [...said.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${word}(?![\\p{L}\\p{N}])`, "giu"))].length;
};

/** What stands where words are still to come. */
const TO_COME = /^(?:tbd|tba|todo|to do|to be (?:added|decided|defined|written)|n\/a|(?:item|task|point|step|topic|entry|note|action item) ?\d{0,2}|add (?:\w+ ){0,3}here|x{3,10}|(?:[\p{L}\p{N}'’]+ ){1,4}placeholder|[^\p{L}\p{N}]*)$/iu;
/** A label in front of what isn't there yet, "Guests:". */
const LABEL = /^[^:：]{1,40}[:：]$/;

/**
 * Whether a text is only headings, labels and empty places: a page to fill in, where a page was asked for (decision
 * 0185). A table counts as words, and so does code. `places`: only where it has an empty place, not headings alone.
 */
export function onlyOutline(markdown: string, places = false): boolean {
  if (markdown.trim() === "") return false;
  let empty = 0;
  const outline = markdown.split(/\r?\n/).every((line) => {
    if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) return true;
    let text = line.replace(/[*_~]/g, "").trim();
    // A mark in front, and a box after it: "- [ ] ", "1. ", "> ".
    text = text.replace(/^(?:[-+•>]|\d{1,3}[.)])(?:\s+|$)/, "").replace(/^\[[ xX]?\](?:\s+|$)/, "").replace(/^[[(<]|[\])>]$/g, "").trim();
    // "Guests: TBD" is a label and what is to come.
    const [, after] = /^[^:：]{1,40}[:：]\s*(\S.*)$/.exec(text) ?? [];
    if (!TO_COME.test(after ?? text) && !LABEL.test(text)) return false;
    if (line.trim() !== "" && !/^\s*(?:[-*_]\s*){3,}$/.test(line)) empty++;
    return true;
  });
  return outline && (!places || empty > 0);
}

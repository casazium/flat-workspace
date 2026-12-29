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

/** Words for the top of the workspace, which has no id. */
const TOP = /^[\s"'`/.<>{}()[\]-]*(?:root|top(?:[ _-]?level)?|workspace(?:[ _-]?root)?|0)[\s"'`/.<>{}()[\]-]*$|^\s*\/\s*$/i;

/**
 * The call as it was meant. `top`: whether "root" may be read as the top: not where a page may be called that, nor
 * where something was meant for Private, as a page inside one of those must not come out where others see it.
 */
export function meantCall(call: ToolCall, known: ReadonlySet<string>, top: boolean): ToolCall {
  if (typeof call.input !== "object" || call.input === null || Array.isArray(call.input)) return call;
  const input: Record<string, unknown> = { ...call.input };
  for (const field of FIELDS) if (typeof input[field] === "string") input[field] = mendedId(input[field], known);
  if (top && typeof input["parentId"] === "string" && TOP.test(input["parentId"])) delete input["parentId"];
  return { ...call, input };
}

/** Rows the model read, by name, where the list was whole and picked out by conditions. */
export type RowList = ReadonlyArray<{ id: string; title: string; cells: Record<string, unknown> }>;
/** A change it proposed to a row: what the cells will read. */
export type RowChange = { rowId: string; cells: ReadonlyArray<{ name: string; shown: string }> };

const ALL = /\b(?:all|every|each|everything)\b/i;
const shownAs = (value: unknown): string => (typeof value === "boolean" ? (value ? "Yes" : "No") : Array.isArray(value) ? value.join(", ") : String(value ?? ""));

/**
 * The rows left out of a change that the person asked for of all of them. Only where two or more of one list were
 * changed, so that it is that list they meant; and not those that read so already.
 */
export function rowsLeft(said: string, lists: readonly RowList[], changes: readonly RowChange[]): RowList {
  const changed = new Set(changes.map((c) => c.rowId));
  if (!ALL.test(said) || changed.size < 2) return [];
  const list = lists.findLast((l) => [...changed].every((id) => l.some((r) => r.id === id)));
  if (list === undefined) return [];
  const cells = changes[0]!.cells;
  const alike = cells.length > 0 && changes.every((c) => JSON.stringify(c.cells) === JSON.stringify(cells));
  return list.filter((r) => !changed.has(r.id) && !(alike && cells.every((c) => shownAs(r.cells[c.name]) === c.shown)));
}

/** What the model is told, once in an answer, when it left rows out. The person never sees it. */
export const rowsLeftTurn = (left: RowList, most: number): UserTurn => ({
  role: "user",
  text: `(From the app, not the person: they asked for this change to all the rows that fit, and your answer has no card yet for these: ${left.slice(0, most).map((r) => `${JSON.stringify(r.title)} (${r.id})`).join(", ")}. Call update_row for each of them now. Leave out one that doesn't fit what they asked for, and don't propose again what has a card.${left.length > most ? ` There are ${left.length - most} more, which don't fit in this answer: say so, and that they can ask for the rest next.` : ""} Then say in a sentence what you proposed. Write nothing about this note.)`,
});

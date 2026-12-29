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

import { MAX_TITLE } from "../agent/tools.ts";

/**
 * A tool call's input as the model meant it (decision 0140). Small models fill in every field of a tool, so one they
 * mean to leave out comes as "" or "None", and a yes or no comes as text. Read as written, the first is refused as a
 * block or a page named nothing, and the second would put a page meant for the person alone in the workspace.
 *
 * Only for chat, where the person sees what a change comes to before it is made. Only the fields named here: a blank
 * where something is required is still refused, and a blank text can be what was meant.
 */

/** The ids and cursors each tool lets a caller leave out. */
const MAY_LEAVE_OUT: Readonly<Record<string, readonly string[]>> = {
  list_pages: ["parentId", "cursor"],
  get_rows: ["cursor"],
  summarize_rows: ["property", "groupBy"],
  create_page: ["parentId"],
  create_database: ["parentId"],
  append_to_page: ["after"],
};

const IDS = ["parentId", "pageId", "databaseId", "rowId"] as const;

const saysNothing = (value: unknown): boolean => value === null || (typeof value === "string" && /^(none|null)?$/i.test(value.trim()));

export function given(tool: string, input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const meant: Record<string, unknown> = { ...input };
  // An id as it is written in a link, which is how answers name pages.
  for (const field of IDS) if (typeof meant[field] === "string") meant[field] = (/^(?:\[[^\]]*\]\()?fw-page:([\w-]+)\)?$/.exec(meant[field].trim())?.[1] ?? meant[field]).trim();
  for (const field of Object.hasOwn(MAY_LEAVE_OUT, tool) ? MAY_LEAVE_OUT[tool]! : []) if (saysNothing(meant[field])) delete meant[field];
  // Any other text stays, a blank too, and is refused: a page or a database is never made in the workspace on a guess.
  if ((tool === "create_page" || tool === "create_database") && typeof meant["private"] === "string") {
    const said = meant["private"].trim().toLowerCase();
    if (said === "true" || said === "yes") meant["private"] = true;
    else if (said === "false" || said === "no") meant["private"] = false;
  }
  // Models write narrow and unbroken spaces, which look the same and which a search for the title wouldn't find.
  // A page named by its title goes by the same.
  for (const field of ["title", "parentId"]) if (typeof meant[field] === "string") meant[field] = meant[field].replace(/[\u00a0\u2000-\u200a\u202f\u205f]/g, " ");
  if (tool === "create_page" && typeof meant["title"] === "string" && typeof meant["markdown"] === "string") meant["markdown"] = withoutTitle(meant["title"], meant["markdown"]);
  if (tool === "update_row") {
    // A blank title beside new values is one left out; on its own it clears the row's title, as asked.
    if (hasValues(meant["cells"])) {
      if (saysNothing(meant["title"])) delete meant["title"];
    } else if (saysNothing(meant["cells"])) delete meant["cells"];
  }
  return meant;
}

/** A title or a heading's words, to compare: models write curly quotes for straight ones, and marks around a name. */
const plain = (words: string) =>
  words.normalize("NFC").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/^[\s*_`]+|[*_`]+$/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/** A heading's line may be longer than the title by its marks. */
const MARKS = 40;

/** A new page's text without headings at its start that only say its title again: the page shows that above its text (decision 0146). */
function withoutTitle(title: string, markdown: string): string {
  // Refused later; comparing it could take seconds.
  if (title.length > MAX_TITLE) return markdown;
  const name = plain(title);
  let text = markdown;
  for (;;) {
    const from = /^(?:[ \t]*\r?\n)*/.exec(text)![0].length;
    const end = text.indexOf("\n", from);
    const line = text.slice(from, end === -1 ? undefined : end).trimEnd();
    const words = line.length > title.length + MARKS ? undefined : /^ {0,3}#{1,6}[ \t]+(.*)$/.exec(line)?.[1];
    // Without closing marks, which stand apart: "# Plan #" is Plan, and "# C#" is C#.
    if (words === undefined || name === "" || plain(words.replace(/[ \t]+#+$/, "")) !== name) return text;
    text = end === -1 ? "" : text.slice(end + 1).replace(/^(?:[ \t]*\r?\n)+/, "");
  }
}

const hasValues = (cells: unknown): boolean => typeof cells === "object" && cells !== null && Object.keys(cells).length > 0;

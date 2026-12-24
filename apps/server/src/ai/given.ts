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
  create_page: ["parentId"],
  append_to_page: ["after"],
};

const saysNothing = (value: unknown): boolean => value === null || (typeof value === "string" && /^(none|null)?$/i.test(value.trim()));

export function given(tool: string, input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const meant: Record<string, unknown> = { ...input };
  for (const field of Object.hasOwn(MAY_LEAVE_OUT, tool) ? MAY_LEAVE_OUT[tool]! : []) if (saysNothing(meant[field])) delete meant[field];
  // Any other text stays, a blank too, and is refused: a page is never made in the workspace on a guess.
  if (tool === "create_page" && typeof meant["private"] === "string") {
    const said = meant["private"].trim().toLowerCase();
    if (said === "true" || said === "yes") meant["private"] = true;
    else if (said === "false" || said === "no") meant["private"] = false;
  }
  if (tool === "update_row") {
    // A blank title beside new values is one left out; on its own it clears the row's title, as asked.
    if (hasValues(meant["cells"])) {
      if (saysNothing(meant["title"])) delete meant["title"];
    } else if (saysNothing(meant["cells"])) delete meant["cells"];
  }
  return meant;
}

const hasValues = (cells: unknown): boolean => typeof cells === "object" && cells !== null && Object.keys(cells).length > 0;

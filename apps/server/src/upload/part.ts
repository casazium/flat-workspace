import { namedPage } from "./changes.ts";
import { commentNames } from "./comments.ts";
import { databaseNames } from "./databases.ts";
import { starredPage } from "./favorites.ts";
import type { Op, Upload } from "./parse.ts";
import type { NamesPages, Part } from "./store.ts";

/**
 * Which pages an upload is decided from, when that is only some of the workspace's (decision 0187). Permission on a page
 * follows from it and the pages above it, so an upload of titles, cells, views, new pages and rows, links between rows,
 * comments, stars and read-only links needs those it names, those its stored rows name (a comment's page), and the
 * parents it gives new pages. store.ts's `loadPart` reads them, with the pages above.
 *
 * What is left out here by mistake makes a save slow, not wrong: the partial world throws NotRead, and apply.ts starts
 * the upload again with everything read.
 */

/** Changes that reach the pages under one, or in the whole workspace. A page moved in or out of the trash, or elsewhere, is one. */
const REACHING = ["parent_id", "scope", "trashed_at"];
function reaches(op: Op): boolean {
  switch (op.table) {
    case "page":
    case "guest_page":
      return op.op === "DELETE" || (op.op === "PATCH" && REACHING.some((column) => column in op.data));
    case "page_share":
    case "workspace_member":
    // A relation names its other database only within the property.
    case "database_property":
    case "formula_definition":
      return true;
    default:
      return false;
  }
}

/**
 * Whether Postgres can be asked for this id. It fails on a NUL, which would lose every operation beside it, and answers
 * half a surrogate pair as another character. No page has such an id: with every page read, the operation is refused.
 */
const askable = (id: string): boolean => id.isWellFormed() && !id.includes("\0");

/** The pages and stored rows an upload names, or null when it is decided from more than those and what is above them. */
export function partOf(actor: string, upload: Upload): Part | null {
  if (upload.ops.some(reaches)) return null;
  const pages = new Set<string>();
  const databases = new Set<string>();
  const rows = new Map<NamesPages, string[]>();
  const stored = (table: NamesPages, id: string) => void rows.set(table, [...(rows.get(table) ?? []), id]);
  for (const op of upload.ops) {
    for (const id of [namedPage(op) ?? [], starredPage(actor, op)].flat()) pages.add(id);
    switch (op.table) {
      case "page":
      case "guest_page": {
        const parent = op.op === "PUT" ? op.data["parent_id"] : undefined;
        if (typeof parent !== "string" || !askable(parent)) break;
        pages.add(parent);
        if (op.data["kind"] === "row") databases.add(parent);
        break;
      }
      case "page_link":
        if (op.op !== "PUT") stored("page_link", op.id);
        break;
      case "database_view":
      case "row_values":
      case "relation_edge":
        for (const id of databaseNames(op).pages) pages.add(id);
        if (op.table !== "row_values") stored(op.table, op.id);
        break;
      case "comment_thread":
      case "comment": {
        const names = commentNames(op);
        for (const id of names.pages) pages.add(id);
        for (const [table, id] of names.rows) stored(table, id);
        break;
      }
    }
  }
  return { pages: [...pages], databases: [...databases], rows };
}

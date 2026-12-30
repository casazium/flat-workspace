import { namedPage } from "./changes.ts";
import { commentNames } from "./comments.ts";
import { databaseNames } from "./databases.ts";
import { starredPage } from "./favorites.ts";
import type { Op, Upload } from "./parse.ts";
import type { NamesPages, Part } from "./store.ts";

/**
 * Which pages an upload is decided from, when that is only some of the workspace's (decision 0187). Permission on a page
 * follows from it and the pages above it, so an upload of titles, cells, views, new pages and rows, links between rows,
 * comments, stars, read-only links and properties needs those it names, those its stored rows name (a comment's page),
 * the parents it gives pages, and the databases its relations point at. Trashing, restoring, deleting, moving and
 * sharing a page reach everything under it, and a change of section the databases related to those (decision 0190).
 * store.ts's `loadPart` reads them, with the pages above.
 *
 * What is left out here by mistake makes a save slow, not wrong: the partial world throws NotRead, and apply.ts starts
 * the upload again with everything read.
 */

/** Columns that, changed, change every page under theirs: a page moved in or out of the trash, or elsewhere. */
const REACHING = ["parent_id", "scope", "trashed_at"];
/** Whether an operation on a page, or on who it is shared with, changes what is under it too. */
const reaches = (op: Op): boolean => op.table === "page_share" || op.op === "DELETE" || (op.op === "PATCH" && REACHING.some((column) => column in op.data));

/**
 * Whether Postgres can be asked for this id. It fails on a NUL, which would lose every operation beside it, and answers
 * half a surrogate pair as another character. No page has such an id: with every page read, the operation is refused.
 */
const askable = (id: string): boolean => id.isWellFormed() && !id.includes("\0");

/** The database a relation points at, as written; undefined for any other property, or one that can't be read. */
function targetOf(property: unknown): string | undefined {
  try {
    const value = (typeof property === "string" ? JSON.parse(property) : property) as { targetDatabaseId?: unknown } | null | undefined;
    const id = value?.targetDatabaseId;
    return typeof id === "string" && askable(id) ? id : undefined;
  } catch {
    // It is refused where it is applied, and the operations beside it aren't.
    return undefined;
  }
}

/** What an upload names, or null when it is decided from the whole workspace: a change of someone's role reaches all that is shared with them. */
export function partOf(actor: string, upload: Upload): Part | null {
  if (upload.ops.some((op) => op.table === "workspace_member")) return null;
  const pages = new Set<string>();
  const under = new Set<string>();
  let sections = false;
  const databases = new Set<string>();
  const rows = new Map<NamesPages, string[]>();
  const stored = (table: NamesPages, id: string) => void rows.set(table, [...(rows.get(table) ?? []), id]);
  for (const op of upload.ops) {
    for (const id of [namedPage(op) ?? [], starredPage(actor, op)].flat()) pages.add(id);
    switch (op.table) {
      case "page":
      case "guest_page":
      case "page_share": {
        if (reaches(op)) for (const id of [namedPage(op) ?? []].flat()) under.add(id);
        if (op.table === "page_share") break;
        if (op.op === "PATCH" && "scope" in op.data) sections = true;
        const parent = op.data["parent_id"];
        if (typeof parent !== "string" || !askable(parent)) break;
        pages.add(parent);
        if (op.op === "PUT" && op.data["kind"] === "row") databases.add(parent);
        break;
      }
      case "page_link":
        if (op.op !== "PUT") stored("page_link", op.id);
        break;
      case "database_view":
      case "row_values":
      case "relation_edge":
      case "database_property":
      case "formula_definition":
        for (const id of databaseNames(op).pages) pages.add(id);
        if (op.table === "database_property") for (const id of [targetOf(op.data["property"]) ?? []].flat()) pages.add(id);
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
  return { pages: [...pages], databases: [...databases], rows, under: [...under], sections };
}

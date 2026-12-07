import type { Change, Code, Page } from "@workspace/access";
import type { Op } from "./parse.ts";

/**
 * What an uploaded row change means, in `packages/access`'s terms (M2 PR 8a). PowerSync sends one entry per local
 * INSERT, UPDATE or DELETE: a PUT with every column, a PATCH with the columns that changed, or a DELETE. A PATCH can
 * stand for several changes at once (a move sets the parent and the sort key together), so it becomes a list, which
 * applies whole or not at all.
 *
 * The client never sets who created a page, whose Private section it is in, or when it was trashed: the server takes
 * those from the session and its own clock. Guests write their own `guest_page` rows, `${userId}:${pageId}`, which
 * stand for the page; their derived columns are ignored.
 */
export class Refusal extends Error {
  override name = "Refusal";
  readonly code: Code;
  constructor(code: Code, message: string) {
    super(message);
    this.code = code;
  }
}

const invalid = (message: string) => new Refusal("invalid", message);

const PAGE_COLUMNS = new Set(["workspace_id", "parent_id", "scope", "title", "icon", "sort_key", "trashed_at"]);
/** Columns of a guest row that the server derives; a guest's device sends them back unchanged, so they're ignored. */
const DERIVED = new Set(["user_id", "page_id", "level"]);
const ID = /^\S{1,200}$/;
export const MAX_TITLE = 2_000;

function title(value: unknown): string {
  if (value === null) return "";
  if (typeof value !== "string" || value.length > MAX_TITLE || !value.isWellFormed()) throw invalid(`a title is text of at most ${MAX_TITLE} characters`);
  return value;
}

function icon(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length < 1 || value.length > 64 || !value.isWellFormed()) throw invalid("an icon is 1 to 64 characters, or none");
  return value;
}

function sortKey(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 200 || !value.isWellFormed()) throw invalid("a sort key is 1 to 200 characters");
  return value;
}

function parent(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !ID.test(value)) throw invalid("a parent is a page id, or none");
  return value;
}

function scope(value: unknown): "workspace" | "private" {
  if (value !== "workspace" && value !== "private") throw invalid("a page is in the workspace or in a Private section");
  return value;
}

/** The page an operation is about, and its columns, with a guest's row mapped to its page. */
export function target(actor: string, op: Op): { pageId: string; data: Record<string, unknown> } {
  const data: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(op.data)) {
    if (op.table === "guest_page" && DERIVED.has(column)) continue;
    if (!PAGE_COLUMNS.has(column)) throw invalid(`column ${column} can't be written`);
    data[column] = value;
  }
  if (op.table === "page") return { pageId: op.id, data };
  const prefix = `${actor}:`;
  // Someone else's row, or a malformed one, is as unknown to this writer as a page that doesn't exist.
  if (!op.id.startsWith(prefix) || op.id.length === prefix.length) throw new Refusal("not_found", `page ${op.id} not found`);
  if (data["scope"] !== undefined && data["scope"] !== "workspace") throw new Refusal("forbidden", "guests have no Private section");
  return { pageId: op.id.slice(prefix.length), data };
}

/**
 * The changes an operation makes to `current` (undefined when the page doesn't exist for the writer). Throws a Refusal
 * for values the schema wouldn't take; whether the writer may make each change is `authorize`'s to say.
 */
export function toChanges(actor: string, op: Op, current: Page | undefined): Change[] {
  const { pageId, data } = target(actor, op);
  if (op.op === "DELETE") return [{ kind: "deletePage", id: pageId }];
  if (op.op === "PUT") {
    if (typeof data["workspace_id"] !== "string" || !ID.test(data["workspace_id"])) throw invalid("a new page names its workspace");
    if (data["trashed_at"] !== undefined && data["trashed_at"] !== null) throw invalid("a new page can't start in the trash");
    return [
      {
        kind: "createPage",
        page: {
          id: pageId,
          workspaceId: data["workspace_id"],
          parentId: parent(data["parent_id"] ?? null),
          scope: data["scope"] === undefined ? "workspace" : scope(data["scope"]),
          title: title(data["title"] ?? null),
          icon: icon(data["icon"] ?? null),
          sortKey: sortKey(data["sort_key"]),
        },
      },
    ];
  }

  // A PATCH. The page must exist for the writer; authorize says not_found in the same words whatever the reason.
  if (current === undefined) return [{ kind: "updatePage", id: pageId, title: "" }];
  if ("workspace_id" in data && data["workspace_id"] !== current.workspaceId) throw invalid("a page can't change workspace");
  const changes: Change[] = [];
  const trash = "trashed_at" in data ? data["trashed_at"] !== null : undefined;
  if (trash === false && current.trashedAt !== null) changes.push({ kind: "restorePage", id: pageId });
  const nextParent = "parent_id" in data ? parent(data["parent_id"]) : current.parentId;
  const nextScope = "scope" in data ? scope(data["scope"]) : current.scope;
  if (nextParent !== current.parentId || nextScope !== current.scope) {
    changes.push({ kind: "movePage", id: pageId, parentId: nextParent, ...(nextScope === current.scope ? {} : { scope: nextScope }) });
  }
  const update: { -readonly [K in "title" | "icon" | "sortKey"]?: string | null } = {};
  if ("title" in data) update.title = title(data["title"]);
  if ("icon" in data) update.icon = icon(data["icon"]);
  if ("sort_key" in data) update.sortKey = sortKey(data["sort_key"]);
  if (Object.keys(update).length > 0) changes.push({ kind: "updatePage", id: pageId, ...update } as Change);
  if (trash === true && current.trashedAt === null) changes.push({ kind: "trashPage", id: pageId });
  return changes;
}

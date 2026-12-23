import { LEVELS, ROLES, type Change, type Code, type Level, type Page, type PageKind, type Role } from "@workspace/access";
import { workspaceNameOf } from "@workspace/schema/workspace-name";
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

export const PAGE_COLUMNS: ReadonlySet<string> = new Set(["workspace_id", "parent_id", "scope", "title", "icon", "sort_key", "trashed_at", "kind"]);
const KINDS: readonly PageKind[] = ["page", "database", "row"];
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

function kind(value: unknown): PageKind {
  if (!KINDS.includes(value as PageKind)) throw invalid("a page is a page, a database or a row");
  return value as PageKind;
}

function scope(value: unknown): "workspace" | "private" {
  if (value !== "workspace" && value !== "private") throw invalid("a page is in the workspace or in a Private section");
  return value;
}

/** A share's or membership's row id, `user_id:rest`, split at the first colon; user ids never hold one. */
export function splitRowId(id: string): { userId: string; rest: string } | undefined {
  const at = id.indexOf(":");
  if (at <= 0 || at === id.length - 1) return undefined;
  return { userId: id.slice(0, at), rest: id.slice(at + 1) };
}

/** The page a page, guest-row, share or new link's operation is about, for the upload's scope; undefined for other tables. */
export function namedPage(op: Op): string | undefined {
  if (op.table === "page") return op.id;
  if (op.table === "guest_page" || op.table === "page_share") return splitRowId(op.id)?.rest;
  if (op.table === "page_link" && op.op === "PUT" && typeof op.data["page_id"] === "string") return op.data["page_id"];
  return undefined;
}

/** The workspace a membership or workspace operation is about, for the upload's scope. */
export function namedWorkspace(op: Op): string | undefined {
  if (op.table === "workspace_member") return splitRowId(op.id)?.rest;
  if (op.table === "workspace") return op.id;
  return undefined;
}

/** The existing link an operation is about, for the upload's scope: a new link names its page instead. */
export const namedLink = (op: Op): string | undefined => (op.table === "page_link" && op.op !== "PUT" ? op.id : undefined);

/** The page an operation is about, and its columns, with a guest's row mapped to its page. */
export function target(actor: string, op: Op): { pageId: string; data: Record<string, unknown> } {
  if (op.keepLinks !== undefined) throw invalid("only a removal or a change of role keeps links");
  const data: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(op.data)) {
    if (op.table === "guest_page" && DERIVED.has(column)) continue;
    // A new page's own maker, as a device notes it: checked, and otherwise ignored, since the session says who made it.
    if (op.table === "page" && op.op === "PUT" && column === "created_by" && value === actor) continue;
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
          ...(data["kind"] === undefined || data["kind"] === null ? {} : { kind: kind(data["kind"]) }),
        },
      },
    ];
  }

  // A PATCH. The page must exist for the writer; authorize says not_found in the same words whatever the reason.
  if (current === undefined) return [{ kind: "updatePage", id: pageId, title: "" }];
  if ("workspace_id" in data && data["workspace_id"] !== current.workspaceId) throw invalid("a page can't change workspace");
  if ("kind" in data && kind(data["kind"]) !== (current.kind ?? "page")) throw invalid("a page's kind is fixed when it is made");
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

/** Columns of a row that only restate its id; a device sends them back unchanged, so they must agree and are ignored. */
function restated(op: Op, columns: Record<string, string>, allowed: ReadonlySet<string>): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const [column, value] of Object.entries(op.data)) {
    if (column in columns) {
      if (value !== columns[column]) throw invalid(`${column} doesn't match the row's id`);
      continue;
    }
    if (!allowed.has(column)) throw invalid(`column ${column} can't be written`);
    data[column] = value;
  }
  return data;
}

function level(value: unknown): Level {
  if (!(LEVELS as readonly unknown[]).includes(value)) throw invalid("a share is view, comment or edit");
  return value as Level;
}

/**
 * A share, `user_id:page_id` (M2 PR 8b). PUT and PATCH set its level; DELETE removes it, and removing one that isn't
 * there changes nothing. A page the writer can't see becomes a change `authorize` answers "not found", whatever else
 * is wrong with the operation, so a refusal never says that the page exists.
 */
export function shareChanges(op: Op, pageVisible: boolean): Change[] {
  if (op.keepLinks !== undefined) throw invalid("only a removal or a change of role keeps links");
  const key = splitRowId(op.id);
  if (key === undefined) throw new Refusal("not_found", `share ${op.id} not found`);
  const unseen: Change = { kind: "setShare", pageId: key.rest, userId: key.userId, level: null };
  if (!pageVisible) return [unseen];
  if (op.op === "DELETE") return [unseen];
  const data = restated(op, { user_id: key.userId, page_id: key.rest }, new Set(["level"]));
  return [{ kind: "setShare", pageId: key.rest, userId: key.userId, level: level(data["level"]) }];
}

function role(value: unknown): Role {
  if (!ROLES.includes(value as Role)) throw invalid("a role is owner, admin, member or guest");
  return value as Role;
}

/**
 * A membership, `user_id:workspace_id` (M2 PR 8b). PATCH changes the role; DELETE removes the person, keeping their
 * row so re-adding them brings back their Private pages. People join only by invite, so there is no PUT. Whether the
 * writer may see the membership at all is apply.ts's to check, against who they see in the workspace.
 */
export function memberChange(op: Op): Change {
  const key = splitRowId(op.id);
  if (key === undefined) throw new Refusal("not_found", `member ${op.id} not found`);
  if (op.op === "PUT") throw invalid("people join a workspace by invite");
  const keepLinks = op.keepLinks === undefined ? {} : { keepLinks: op.keepLinks };
  if (op.op === "DELETE") return { kind: "setRole", workspaceId: key.rest, userId: key.userId, role: null, ...keepLinks };
  const data = restated(op, { user_id: key.userId, workspace_id: key.rest }, new Set(["role"]));
  if (!("role" in data)) throw invalid("nothing to change");
  return { kind: "setRole", workspaceId: key.rest, userId: key.userId, role: role(data["role"]), ...keepLinks };
}

/** A link's token is 256 random bits; the device sends only its SHA-256, as 64 lowercase hex digits. */
const TOKEN_HASH = /^[0-9a-f]{64}$/;
export const LINK_COLUMNS: ReadonlySet<string> = new Set(["page_id", "workspace_id", "token_hash", "created_by", "created_at", "revoked_at"]);

/** A new link, with the hash of its token, which `packages/access` doesn't hold but the server stores. */
export type LinkWrite = { changes: Change[]; tokenHash?: string };

/**
 * A read-only link, `page_link` (M2 PR 12a). The device makes the token, shows its URL once, and uploads only the
 * token's hash. A PUT makes the link; a PATCH that sets `revoked_at` revokes it, for good. A link is never deleted, so
 * the workspace's list can show it, and a revoked one never comes back. The server sets who made it and when.
 *
 * `known` says whether the writer can see the link (a PATCH or DELETE) or its page (a PUT). One they can't see becomes
 * a change `authorize` answers "not found", whatever else is wrong with the operation. `pageWorkspace` is the linked
 * page's workspace, for a PUT that restates it; `revoked` says whether the link a PATCH names is revoked already.
 */
export function linkChanges(actor: string, op: Op, known: boolean, { pageWorkspace, revoked: wasRevoked = false }: { pageWorkspace?: string | undefined; revoked?: boolean } = {}): LinkWrite {
  if (op.keepLinks !== undefined) throw invalid("only a removal or a change of role keeps links");
  const pageId = typeof op.data["page_id"] === "string" ? op.data["page_id"] : "";
  if (op.op === "PUT" && !known) return { changes: [{ kind: "createLink", id: op.id, pageId }] };
  if (op.op !== "PUT" && !known) return { changes: [{ kind: "revokeLink", id: op.id }] };
  if (op.op === "DELETE") throw invalid("a link is revoked, not deleted");
  for (const column of Object.keys(op.data)) if (!LINK_COLUMNS.has(column)) throw invalid(`column ${column} can't be written`);
  const revoked = op.data["revoked_at"];
  if (revoked !== undefined && revoked !== null && (typeof revoked !== "string" || revoked.length === 0)) throw invalid("revoked_at is a time, or none");
  if (op.op === "PATCH") {
    for (const column of Object.keys(op.data)) if (column !== "revoked_at") throw invalid(`column ${column} can't be changed; make a new link instead`);
    if (!("revoked_at" in op.data)) throw invalid("nothing to change");
    if (revoked === null && wasRevoked) throw invalid("a revoked link never comes back; make a new one");
    // Revoking again changes nothing, but is still checked; "unrevoking" a live link changes nothing.
    return { changes: revoked === null ? [] : [{ kind: "revokeLink", id: op.id }] };
  }
  const hash = op.data["token_hash"];
  if (typeof hash !== "string" || !TOKEN_HASH.test(hash)) throw invalid("a new link carries its token's SHA-256 as 64 lowercase hex digits");
  if (revoked !== undefined && revoked !== null) throw invalid("a new link can't start revoked");
  if ("workspace_id" in op.data && op.data["workspace_id"] !== pageWorkspace) throw invalid("workspace_id doesn't match the page's");
  if ("created_by" in op.data && op.data["created_by"] !== actor) throw invalid("a link is made by whoever uploads it");
  return { changes: [{ kind: "createLink", id: op.id, pageId }], tokenHash: hash };
}

/**
 * The workspace row: its switch for read-only links (M2 PR 12a) and its name (decision 0129) are written here.
 * Workspaces are made by the operator and by `POST /api/workspaces`, and deleted by a route of their own, so there is
 * no PUT or DELETE. `known` says whether the writer is in the workspace.
 */
export function workspaceChanges(op: Op, known: boolean): Change[] {
  if (op.keepLinks !== undefined) throw invalid("only a removal or a change of role keeps links");
  if (!known) return [{ kind: "setLinks", workspaceId: op.id, enabled: true }];
  if (op.op !== "PATCH") throw invalid("a workspace is only changed here");
  for (const column of Object.keys(op.data)) if (column !== "links_enabled" && column !== "name") throw invalid(`column ${column} can't be written`);
  const changes: Change[] = [];
  if ("links_enabled" in op.data) {
    const value = op.data["links_enabled"];
    // The device's SQLite holds a boolean as 0 or 1.
    if (value !== true && value !== false && value !== 0 && value !== 1) throw invalid("links_enabled is true or false");
    changes.push({ kind: "setLinks", workspaceId: op.id, enabled: value === true || value === 1 });
  }
  if ("name" in op.data) {
    const name = workspaceNameOf(op.data["name"]);
    if (name === null) throw invalid("a workspace name is 1 to 200 visible characters");
    changes.push({ kind: "renameWorkspace", workspaceId: op.id, name });
  }
  if (changes.length === 0) throw invalid("nothing to change");
  return changes;
}

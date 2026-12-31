import { commentSchema, commentToText } from "@workspace/editor";
import type { Unsaved } from "../rows/writes.ts";

/**
 * The "couldn't save" list's words (M2 PR 10b): what each refused change was, and why the server refused it. A change
 * the server refused isn't undone on the device; the server's copy replaces it at the next sync, so the list is how a
 * person learns that their change didn't stick.
 */

const sentence = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;
const quoted = (text: string) => `“${text.trim() === "" ? "Untitled" : text}”`;

const ROLE_WORDS: Record<string, string> = { owner: "an owner", admin: "an admin", member: "a member", guest: "a guest" };

/**
 * A guest's change to their own row, `user:page`, is a change to the page (M2 PR 11d), and reads as one. The derived
 * columns a new row carries (the person, the page, the level) say nothing the words use.
 */
const asPage = (u: Unsaved): Unsaved => ({ ...u, table: "page", rowId: u.rowId.slice(u.rowId.indexOf(":") + 1) });

/** A membership's or share's row id is `user_id:rest`; the person is before the first colon. */
const personOf = (rowId: string): string => rowId.slice(0, Math.max(rowId.indexOf(":"), 0));
const pageOfShare = (rowId: string): string => rowId.slice(rowId.indexOf(":") + 1);

/**
 * What the change was. `titleOf` names a page the device still holds, and `nameOf` a person by their user id (M2 PR
 * 11a); one the device no longer holds is "a page" or "someone".
 */
/** The tables of a database (M3 PR 3), whose changes carry ids and JSON rather than titles. */
const DATABASE_TABLES = new Set(["database_property", "formula_definition", "database_view", "row_values", "relation_edge", "property_conflicts"]);

/** The view a change carried (M3 PR 4), as JSON text or the object itself, or undefined. */
function viewOf(u: Unsaved): { name?: unknown } | undefined {
  const raw = u.data["view"];
  if (typeof raw === "object" && raw !== null) return raw as { name?: unknown };
  if (typeof raw !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as { name?: unknown }) : undefined;
  } catch {
    return undefined;
  }
}

/** The property a change carried, as JSON text (or the object itself), or undefined. */
function propertyOf(u: Unsaved): { name?: unknown; deletedAt?: unknown } | undefined {
  const raw = u.data["property"];
  if (raw !== null && typeof raw === "object") return raw as { name?: unknown };
  if (typeof raw !== "string") return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === "object" ? (value as { name?: unknown }) : undefined;
  } catch {
    return undefined;
  }
}

function describeDatabase(u: Unsaved): string {
  const row = u.name === undefined ? "a row" : quoted(u.name);
  switch (u.table) {
    case "row_values":
      return u.op === "PUT" ? `Values of the new row ${row}` : `Editing ${row}`;
    case "database_property": {
      const carried = propertyOf(u);
      const named = typeof carried?.name === "string" ? carried.name : u.name;
      const property = named === undefined ? "a property" : `the property ${quoted(named)}`;
      if (u.op === "PUT") return `Adding ${property}`;
      if (typeof carried?.deletedAt === "string") return `Deleting ${property}`;
      return carried === undefined ? `Moving ${property}` : `Changing ${property}`;
    }
    case "relation_edge":
      return `Linking ${row}`;
    case "formula_definition": {
      const formula = u.name === undefined ? "a formula" : `the formula ${quoted(u.name)}`;
      // A lost edit isn't gone: the server keeps it for its author, under the formula (M3 PR 5b).
      if (u.status === "conflict" || u.status === "skipped:dependency") return `Changing ${formula} (someone else changed it first; yours is kept with the formula)`;
      return u.op === "PUT" ? `Adding ${formula}` : `Changing ${formula}`;
    }
    // property_conflicts, the last of the tables: its one write is a dismissal.
    case "database_view": {
      const carried = viewOf(u)?.name;
      const named = typeof carried === "string" ? carried : u.name;
      const view = named === undefined ? "a view" : `the view ${quoted(named)}`;
      return u.op === "PUT" ? `Adding ${view}` : u.op === "DELETE" ? `Deleting ${view}` : `Changing ${view}`;
    }
    default:
      return "Dismissing a formula edit that didn't save";
  }
}

/**
 * The text of a comment the server refused, or null for any other change. The sync takes it off the page, so this list
 * is the one place it's still held. Read without the limits a comment has, since being over one may be why.
 */
export function unsavedText(u: Unsaved, nameOf: (userId: string) => string | undefined = () => undefined): string | null {
  if (u.table !== "comment" || typeof u.data["body"] !== "string") return null;
  try {
    const { text } = commentToText(commentSchema.nodeFromJSON(JSON.parse(u.data["body"])), (_kind, id) => nameOf(id) ?? "someone");
    return text.trim() === "" ? null : text;
  } catch {
    return null;
  }
}

const LETTING = { edit: "edit", comment: "comment on", view: "only view" } as const;

export function describeUnsaved(u: Unsaved, titleOf: (id: string) => string | undefined, nameOf: (userId: string) => string | undefined = () => undefined): string {
  if (u.table === "guest_page") return describeUnsaved(asPage(u), titleOf, nameOf);
  if (DATABASE_TABLES.has(u.table)) return describeDatabase(u);
  if (u.table === "page_body") return `What you'd written offline in ${typeof u.data["title"] === "string" ? quoted(u.data["title"]) : "a page"}`;
  if (u.table === "comment_thread") {
    if (u.op === "PUT") return "Starting a comment thread";
    if (u.op === "DELETE") return "Deleting a comment thread";
    return "resolved_at" in u.data ? (u.data["resolved_at"] === null ? "Reopening a comment thread" : "Resolving a comment thread") : "A change to a comment thread";
  }
  if (u.table === "notification") return u.data["read_at"] === null ? "Marking a notification unread" : "Marking a notification read";
  if (u.table === "notification_setting") {
    const [what, value] = typeof u.data["slack"] === "number" ? ["Slack messages", u.data["slack"]] : ["email", u.data["email"]];
    return `Turning ${what} from the inbox ${value === 0 ? "off" : "on"}`;
  }
  if (u.table === "favorite") {
    const known = titleOf(pageOfShare(u.rowId));
    const page = known === undefined ? "a page" : quoted(known);
    return u.op === "PUT" ? `Adding ${page} to Favorites` : u.op === "DELETE" ? `Removing ${page} from Favorites` : `Moving ${page} in Favorites`;
  }
  if (u.table === "workspace") {
    if (typeof u.data["name"] === "string") return `Renaming the workspace to ${quoted(u.data["name"])}`;
    return "links_enabled" in u.data ? `Turning links to the workspace's pages ${Number(u.data["links_enabled"]) === 0 ? "off" : "on"}` : "A change to the workspace";
  }
  if (u.table === "comment") return u.op === "PUT" ? "Adding a comment" : u.op === "DELETE" ? "Deleting a comment" : "Editing a comment";
  const who = u.table === "workspace_member" || u.table === "page_share" ? nameOf(personOf(u.rowId)) : undefined;
  const person = who === undefined || who.trim() === "" ? "someone" : who;
  if (u.table === "page_share") {
    const known = titleOf(pageOfShare(u.rowId));
    const page = known === undefined ? "a page" : quoted(known);
    if (u.op === "DELETE") return `Stopping sharing ${page} with ${person}`;
    const level = u.data["level"];
    if (level !== "edit" && level !== "comment" && level !== "view") return `A change to sharing ${page}`;
    return u.op === "PUT" ? `Sharing ${page} with ${person} (can ${level})` : `Letting ${person} ${LETTING[level]} ${page}`;
  }
  if (u.table === "workspace_member") {
    if (u.op === "DELETE") return `Removing ${person} from the workspace`;
    const role = u.data["role"];
    return typeof role === "string" && Object.hasOwn(ROLE_WORDS, role) ? `Making ${person} ${ROLE_WORDS[role]}` : `A change to ${person}'s membership`;
  }
  const known = titleOf(u.rowId);
  const name = known === undefined ? "a page" : quoted(known);
  if (u.table !== "page") return `A change to ${name}`;
  if (u.op === "PUT") {
    const title = quoted(typeof u.data["title"] === "string" ? u.data["title"] : "");
    return u.data["kind"] === "database" ? `New database ${title}` : u.data["kind"] === "row" ? "New row" : `New page ${title}`;
  }
  if (u.op === "DELETE") return `Deleting ${name}`;
  if (typeof u.data["title"] === "string") return `Renaming ${name} to ${quoted(u.data["title"])}`;
  if (u.data["scope"] === "private") return `Moving ${name} into Private`;
  if (u.data["scope"] === "workspace") return `Moving ${name} out of Private`;
  if (isMove(u)) return `Moving ${name}`;
  if ("trashed_at" in u.data) return u.data["trashed_at"] === null ? `Restoring ${name}` : `Moving ${name} to the trash`;
  return `A change to ${name}`;
}

/** A star is refused for its page, or for how many there are. */
const FAVORITE_REASONS: Record<string, string> = {
  "rejected:too_large": "A workspace has at most 100 favorites, pages in the trash included. Remove one to add another.",
  "skipped:dependency": "An earlier change to the same favorite wasn't saved.",
};

const REASONS: Record<string, string> = {
  "rejected:not_found": "The page isn't in the workspace any more.",
  "rejected:forbidden": "You can't make this change.",
  "rejected:invalid": "The server couldn't accept the change.",
  "rejected:cycle": "A page can't go inside itself.",
  "rejected:last_owner": "A workspace needs an owner.",
  "rejected:too_large": "The change is too large.",
  "rejected:clock": "This device's clock is ahead of the server's.",
  "rejected:payload_mismatch": "A different change was already saved under the same id.",
  "skipped:dependency": "An earlier change to the same page wasn't saved.",
  expired: "It was made more than 30 days ago.",
};

/** Where a change to a membership needs other words than a change to a page. */
const MEMBER_REASONS: Record<string, string> = {
  "rejected:not_found": "They aren't in the workspace any more.",
  "skipped:dependency": "An earlier change to the same person wasn't saved.",
};

/** A change to the workspace itself: its name, or whether its pages can be linked. */
const WORKSPACE_REASONS: Record<string, string> = {
  "rejected:not_found": "You aren't in the workspace any more.",
  "rejected:forbidden": "Only the workspace's owners and admins can change this.",
  "skipped:dependency": "An earlier change to the workspace wasn't saved.",
};

/** Where a change to a share needs other words (M2 PR 11b): the server refuses sharing a Private page, or with someone outside the workspace, as invalid. */
const SHARE_REASONS: Record<string, string> = {
  "rejected:invalid": "The page is Private, or they aren't in the workspace any more.",
  "skipped:dependency": "An earlier change to the same share wasn't saved.",
};

/** A page change that moved it (M2 PR 11c): PowerSync sends only the columns a move changed. */
const isMove = (u: Unsaved): boolean => u.table === "page" && u.op === "PATCH" && ("parent_id" in u.data || "scope" in u.data || "sort_key" in u.data);

/** Taking a page out of the trash. The server refuses it as invalid while a page it's in is there too (decision 0131). */
const isRestore = (u: Unsaved): boolean => u.table === "page" && u.op === "PATCH" && u.data["trashed_at"] === null;

/** Why the server refused it, in words; a status this app doesn't know says so. */
export function unsavedReason(u: Unsaved): string {
  if (u.table === "guest_page") return unsavedReason(asPage(u));
  if (u.table === "page_body") return "The page went to the trash or was deleted, or you can no longer open it.";
  // A database change is refused for a reason only the server's words say: which value, which limit (M3 PR 3).
  if (DATABASE_TABLES.has(u.table)) {
    if (u.status === "rejected:not_found") return "The database or row isn't here any more.";
    if (u.status === "skipped:dependency") return "An earlier change to the same row or property wasn't saved.";
    if (u.status.startsWith("rejected:") && u.status !== "rejected:request" && u.reason !== null && u.reason.trim() !== "") return sentence(u.reason);
  }
  if (u.table === "workspace_member" && Object.hasOwn(MEMBER_REASONS, u.status)) return MEMBER_REASONS[u.status]!;
  // A plan's member cap (M7 PR 1): only the server's words say which plan, how many it allows and what to do.
  if (u.table === "workspace_member" && u.status === "rejected:too_large" && u.reason !== null && u.reason.trim() !== "") return sentence(u.reason);
  if (u.table === "workspace" && Object.hasOwn(WORKSPACE_REASONS, u.status)) return WORKSPACE_REASONS[u.status]!;
  if (u.table === "favorite" && Object.hasOwn(FAVORITE_REASONS, u.status)) return FAVORITE_REASONS[u.status]!;
  // What one guest may be given has several limits, and only the server's words say which was met (decision 0201).
  if (u.table === "page_share" && u.status === "rejected:too_large" && u.reason !== null && u.reason.trim() !== "") return sentence(u.reason);
  if (u.table === "page_share" && Object.hasOwn(SHARE_REASONS, u.status)) return SHARE_REASONS[u.status]!;
  // A refused move has many possible reasons, and the server's own words say which (M2 PR 11c).
  if (isMove(u) && u.status.startsWith("rejected:") && u.reason !== null && u.reason.trim() !== "") return sentence(u.reason);
  if (isRestore(u) && u.status === "rejected:invalid") return "The page it's in is in the trash. That one has to be restored first, by someone who can edit it.";
  if (u.status === "rejected:request") return u.reason === null || u.reason.trim() === "" ? "The server refused the request." : sentence(u.reason);
  return Object.hasOwn(REASONS, u.status) ? REASONS[u.status]! : `The server refused it (${u.status}).`;
}

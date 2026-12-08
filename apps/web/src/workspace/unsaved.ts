import type { Unsaved } from "../rows/writes.ts";

/**
 * The "couldn't save" list's words (M2 PR 10b): what each refused change was, and why the server refused it. A change
 * the server refused isn't undone on the device; the server's copy replaces it at the next sync, so the list is how a
 * person learns that their change didn't stick.
 */

const quoted = (text: string) => `“${text.trim() === "" ? "Untitled" : text}”`;

const ROLE_WORDS: Record<string, string> = { owner: "an owner", admin: "an admin", member: "a member", guest: "a guest" };

/**
 * What the change was. `titleOf` names a page the device still holds, and `nameOf` a person by their membership row
 * (M2 PR 11a); one the device no longer holds is "a page" or "someone".
 */
export function describeUnsaved(u: Unsaved, titleOf: (id: string) => string | undefined, nameOf: (id: string) => string | undefined = () => undefined): string {
  if (u.table === "workspace_member") {
    const who = nameOf(u.rowId);
    const person = who === undefined || who.trim() === "" ? "someone" : who;
    if (u.op === "DELETE") return `Removing ${person} from the workspace`;
    const role = u.data["role"];
    return typeof role === "string" && Object.hasOwn(ROLE_WORDS, role) ? `Making ${person} ${ROLE_WORDS[role]}` : `A change to ${person}'s membership`;
  }
  const known = titleOf(u.rowId);
  const name = known === undefined ? "a page" : quoted(known);
  if (u.table !== "page") return `A change to ${name}`;
  if (u.op === "PUT") return `New page ${quoted(typeof u.data["title"] === "string" ? u.data["title"] : "")}`;
  if (u.op === "DELETE") return `Deleting ${name}`;
  if (typeof u.data["title"] === "string") return `Renaming ${name} to ${quoted(u.data["title"])}`;
  if ("trashed_at" in u.data) return u.data["trashed_at"] === null ? `Restoring ${name}` : `Moving ${name} to the trash`;
  return `A change to ${name}`;
}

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

/** Why the server refused it, in words; a status this app doesn't know says so. */
export function unsavedReason(u: Unsaved): string {
  if (u.table === "workspace_member" && Object.hasOwn(MEMBER_REASONS, u.status)) return MEMBER_REASONS[u.status]!;
  if (u.status === "rejected:request") return u.reason === null || u.reason.trim() === "" ? "The server refused the request." : `${u.reason[0]!.toUpperCase()}${u.reason.slice(1)}.`;
  return Object.hasOwn(REASONS, u.status) ? REASONS[u.status]! : `The server refused it (${u.status}).`;
}

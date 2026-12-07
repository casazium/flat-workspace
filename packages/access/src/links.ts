import { isWithin } from "./pages.ts";
import { may } from "./roles.ts";
import type { Access, Link } from "./types.ts";
import { roleOf, type AccessView } from "./view.ts";

/**
 * What a read-only link gives on a page: `view` on the linked page and its subpages, nothing anywhere
 * else. An unknown, revoked, trashed or switched-off link gives `none`, and the server answers each of
 * them with the same 404. `link` is whatever the server found for the token's hash, if anything.
 *
 * A link also gives nothing once its creator is no longer a member who could make it. Removing someone
 * revokes their links (changes.ts); this check means a revocation the server missed still can't leave a
 * former member reading the page live.
 */
export function linkAccess(view: AccessView, link: Link | undefined, pageId: string): Access {
  if (!link || link.revoked || !view.linksEnabled(link.workspaceId)) return "none";
  if (!may(roleOf(view, link.workspaceId, link.createdBy), "createLink")) return "none";
  const root = view.page(link.pageId);
  const page = view.page(pageId);
  if (!root || !page || root.workspaceId !== link.workspaceId || page.workspaceId !== link.workspaceId) return "none";
  if (root.scope !== "workspace" || page.scope !== "workspace" || root.trashedAt !== null || page.trashedAt !== null) return "none";
  return isWithin(view, pageId, root.id) ? "view" : "none";
}

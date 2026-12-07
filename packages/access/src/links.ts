import { isWithin } from "./pages.ts";
import type { Access, Link } from "./types.ts";
import type { AccessView } from "./view.ts";

/**
 * What a read-only link gives on a page: `view` on the linked page and its subpages, nothing anywhere
 * else. An unknown, revoked, trashed or switched-off link gives `none`, and the server answers each of
 * them with the same 404. `link` is whatever the server found for the token's hash, if anything.
 */
export function linkAccess(view: AccessView, link: Link | undefined, pageId: string): Access {
  if (!link || link.revoked || !view.linksEnabled(link.workspaceId)) return "none";
  const root = view.page(link.pageId);
  const page = view.page(pageId);
  if (!root || !page || root.workspaceId !== link.workspaceId || page.workspaceId !== link.workspaceId) return "none";
  if (root.scope !== "workspace" || page.scope !== "workspace" || root.trashedAt !== null || page.trashedAt !== null) return "none";
  return isWithin(view, pageId, root.id) ? "view" : "none";
}

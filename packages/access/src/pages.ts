import { LEVELS, type Access, type Page } from "./types.ts";
import { roleOf, type AccessView } from "./view.ts";

/** The page and its ancestors, nearest first. Stops at a missing parent, and at a cycle rather than looping. */
export function ancestry(view: AccessView, pageId: string): Page[] {
  const out: Page[] = [];
  const seen = new Set<string>();
  for (let at = view.page(pageId); at && !seen.has(at.id); at = at.parentId === null ? undefined : view.page(at.parentId)) {
    seen.add(at.id);
    out.push(at);
  }
  return out;
}

/** Is `pageId` the page `rootId` or somewhere under it? */
export const isWithin = (view: AccessView, pageId: string, rootId: string): boolean => ancestry(view, pageId).some((p) => p.id === rootId);

/** The page and everything under it, parents before children. Empty if the page doesn't exist. */
export function subtree(view: AccessView, rootId: string): string[] {
  if (!view.page(rootId)) return [];
  const out = [rootId];
  const seen = new Set(out);
  for (let i = 0; i < out.length; i++) {
    for (const child of view.children(out[i]!)) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
    }
  }
  return out;
}

/**
 * A guest's level on a workspace page: the highest level shared with them on the page or any ancestor,
 * so edit beats comment and comment beats view. The caller has checked they are a guest in the page's workspace.
 */
export function guestLevel(view: AccessView, userId: string, page: Page): Access {
  if (page.scope !== "workspace") return "none";
  let level: Access = "none";
  for (const at of ancestry(view, page.id)) {
    for (const s of view.sharesOn(at.id)) {
      if (s.userId !== userId) continue;
      if (s.level === "edit") return "edit";
      level = higher(level, s.level);
    }
  }
  return level;
}

/** Where an access stands: none, then each level in LEVELS' order. */
export const rank = (access: Access): number => (access === "none" ? 0 : LEVELS.indexOf(access) + 1);
/** The higher of two accesses. */
export const higher = <A extends Access>(a: A, b: A): A => (rank(b) > rank(a) ? b : a);
/** Whether an access lets someone comment: comment or edit. */
export const mayComment = (access: Access): boolean => rank(access) >= rank("comment");

/**
 * What `userId` may do with a page's row: owners, admins and members edit every workspace page; a
 * Private page is its owner's alone, whatever their role; guests get what is shared with them. Removed
 * members and strangers get nothing. Trashed pages keep their access, so the trash works.
 */
export function pageAccess(view: AccessView, userId: string, pageId: string): Access {
  const page = view.page(pageId);
  if (!page) return "none";
  const role = roleOf(view, page.workspaceId, userId);
  if (role === undefined) return "none";
  if (page.scope === "private") return page.ownerId === userId ? "edit" : "none";
  return role === "guest" ? guestLevel(view, userId, page) : "edit";
}

/** What `userId` may do with a page's body (a document connection): as its row, but nothing once it is in the trash. */
export function bodyAccess(view: AccessView, userId: string, pageId: string): Access {
  const page = view.page(pageId);
  return page && page.trashedAt === null ? pageAccess(view, userId, pageId) : "none";
}

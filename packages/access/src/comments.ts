import { mayComment, pageAccess } from "./pages.ts";
import { OK, reject, type Verdict } from "./verdict.ts";
import { roleOf, type AccessView } from "./view.ts";

/**
 * Who may do what with comments (M5 plan, "Permissions, summed up"). Anyone who can read a page reads its threads;
 * commenting needs the `comment` level or more (members always have edit); a comment is changed only by its author;
 * owners and admins may delete anyone's on workspace pages; nothing is written on a page in the trash. Read-only
 * links never reach comments: the server serves them none.
 */
export type CommentAction =
  /** Start a thread, or reply in one. */
  | { readonly kind: "write"; readonly pageId: string }
  /** Change a comment's text. */
  | { readonly kind: "edit"; readonly pageId: string; readonly authorId: string }
  | { readonly kind: "delete"; readonly pageId: string; readonly authorId: string }
  /** Resolve or reopen a thread. */
  | { readonly kind: "resolve"; readonly pageId: string };

/** Whether `userId` sees a page's threads: whenever they can read the page. */
export const mayReadComments = (view: AccessView, userId: string, pageId: string): boolean => pageAccess(view, userId, pageId) !== "none";

export function authorizeComment(view: AccessView, actor: string, action: CommentAction): Verdict {
  const page = view.page(action.pageId);
  const access = pageAccess(view, actor, action.pageId);
  if (!page || access === "none") return reject("not_found", `page ${action.pageId} not found`);
  if (page.trashedAt !== null) return reject("forbidden", "the page is in the trash");
  if (!mayComment(access)) return reject("forbidden", "you can view this page but not comment on it");
  switch (action.kind) {
    case "write":
    case "resolve":
      return OK;
    case "edit":
      return action.authorId === actor ? OK : reject("forbidden", "only its author changes a comment");
    case "delete": {
      if (action.authorId === actor) return OK;
      const role = roleOf(view, page.workspaceId, actor);
      return page.scope === "workspace" && (role === "owner" || role === "admin") ? OK : reject("forbidden", "only its author, an owner or an admin deletes a comment");
    }
  }
}

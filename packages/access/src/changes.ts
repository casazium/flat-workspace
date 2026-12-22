import { PageMap } from "./pagemap.ts";
import { isWithin, pageAccess, subtree } from "./pages.ts";
import { MAX_WORKSPACES_PER_USER, may, roleChange } from "./roles.ts";
import type { Level, Link, Member, Page, PageKind, Role, Scope, Share } from "./types.ts";
import { OK, reject, type Verdict } from "./verdict.ts";
import { roleOf, viewOf, type AccessView, type World } from "./view.ts";

/**
 * Every change that reads or alters access, as the write endpoint receives them. `authorize` decides,
 * `applyChange` says what each does to the rows (the reference the server's SQL must match), and
 * `affectedPages` says which pages' guest rows to recompute (guest.ts).
 */
export type NewPage = {
  readonly id: string;
  readonly workspaceId: string;
  readonly parentId: string | null;
  readonly scope: Scope;
  readonly title: string;
  readonly icon?: string | null;
  readonly sortKey: string;
  /** A page unless given: a database, or a row, whose parent must be a database. */
  readonly kind?: PageKind;
};

export type Change =
  | { readonly kind: "createPage"; readonly page: NewPage }
  | { readonly kind: "updatePage"; readonly id: string; readonly title?: string; readonly icon?: string | null; readonly sortKey?: string }
  | { readonly kind: "trashPage"; readonly id: string }
  | { readonly kind: "restorePage"; readonly id: string }
  /** Move under another parent, or to the top; with `scope`, into or out of the mover's Private section. */
  | { readonly kind: "movePage"; readonly id: string; readonly parentId: string | null; readonly scope?: Scope }
  /** Delete a trashed page and everything under it for good. */
  | { readonly kind: "deletePage"; readonly id: string }
  | { readonly kind: "setShare"; readonly pageId: string; readonly userId: string; readonly level: Level | null }
  /**
   * Change someone's role, or remove them (null). A change that takes away their right to make links (removal,
   * or becoming a guest) revokes their links, except those an owner or admin keeps in `keepLinks`, which
   * then become that owner's or admin's.
   */
  | { readonly kind: "setRole"; readonly workspaceId: string; readonly userId: string; readonly role: Role | null; readonly keepLinks?: readonly string[] }
  | { readonly kind: "createLink"; readonly id: string; readonly pageId: string }
  | { readonly kind: "revokeLink"; readonly id: string }
  | { readonly kind: "setLinks"; readonly workspaceId: string; readonly enabled: boolean }
  /** `name` as it is to be stored: the caller has checked it. */
  | { readonly kind: "renameWorkspace"; readonly workspaceId: string; readonly name: string };

const NOT_FOUND = (id: string): Verdict => reject("not_found", `page ${id} not found`);

/** Can `actor` edit the page? A page they can't read doesn't exist for them. */
function needEdit(view: AccessView, actor: string, pageId: string): Verdict {
  const access = pageAccess(view, actor, pageId);
  if (access === "none") return NOT_FOUND(pageId);
  return access === "edit" ? OK : reject("forbidden", "you can view this page but not edit it");
}

/**
 * Can `actor` put a page of `scope` and `kind` in workspace `workspaceId` under `parentId` (null: at the top)? A row's
 * parent is a database, and a database holds nothing but rows (M3).
 */
function needParent(view: AccessView, actor: string, workspaceId: string, scope: Scope, parentId: string | null, kind: PageKind = "page"): Verdict {
  const role = roleOf(view, workspaceId, actor);
  if (kind === "row" && (parentId === null || view.page(parentId)?.kind !== "database")) {
    return parentId !== null && pageAccess(view, actor, parentId) === "none" ? NOT_FOUND(parentId) : reject("invalid", "a row goes in a database");
  }
  if (kind !== "row" && parentId !== null && view.page(parentId)?.kind === "database" && pageAccess(view, actor, parentId) !== "none") {
    return reject("invalid", "only rows go directly in a database");
  }
  if (parentId === null) {
    if (scope === "workspace" && !may(role, "createTopLevel")) return reject("forbidden", "guests can't make top-level pages");
    return OK;
  }
  const parent = view.page(parentId);
  if (!parent || parent.workspaceId !== workspaceId) return NOT_FOUND(parentId);
  const edit = needEdit(view, actor, parentId);
  if (!edit.ok) return edit;
  if (parent.scope !== scope) return reject("invalid", "a page is in the same section as its parent");
  if (parent.trashedAt !== null) return reject("invalid", "the parent is in the trash");
  return OK;
}

/**
 * May `actor` move this workspace page, with everything under it, into their Private section? Only if they
 * created every page in it and nothing in it is shared or linked. No role bypasses this: Private is
 * invisible to owners and admins too, so no one person may take pages others made, or depend on, out of
 * the workspace. Trashing stays open to editors, and everyone sees and can undo it. Relations, which this package
 * doesn't know, are checked by the server: none may join a database that moves to one that doesn't, either way.
 */
function intoPrivate(view: AccessView, actor: string, pageId: string): Verdict {
  const ids = subtree(view, pageId);
  if (ids.some((id) => view.page(id)!.createdBy !== actor)) {
    return reject("forbidden", "only pages you made, with nothing under them made by others, move into your Private section");
  }
  if (ids.some((id) => view.sharesOn(id).length > 0 || view.linksOn(id).some((l) => !l.revoked))) {
    return reject("invalid", "remove its shares and links before moving it into your Private section");
  }
  return OK;
}

/** Does this role take away the right to make links? */
const losesLinks = (role: Role | null): boolean => !may(role ?? undefined, "createLink");

/** May `actor` keep these of `change.userId`'s links? Only an owner or admin removing or demoting someone else. */
function keeping(view: AccessView, actor: string, change: Extract<Change, { kind: "setRole" }>): Verdict {
  const keep = change.keepLinks ?? [];
  if (keep.length === 0) return OK;
  if (!losesLinks(change.role) || actor === change.userId || !may(roleOf(view, change.workspaceId, actor), "switchLinks")) {
    return reject("forbidden", "an owner or admin may keep links only of someone they remove or make a guest");
  }
  for (const id of keep) {
    const link = view.link(id);
    if (!link || link.revoked || link.workspaceId !== change.workspaceId || link.createdBy !== change.userId) return reject("invalid", `link ${id} isn't one of theirs to keep`);
  }
  return OK;
}

/** May `actor` make this change? Checked under the workspace's access lock, against current rows. */
export function authorize(view: AccessView, actor: string, change: Change): Verdict {
  switch (change.kind) {
    case "createPage": {
      const { page } = change;
      if (view.page(page.id)) return reject("invalid", `page ${page.id} already exists`);
      const role = roleOf(view, page.workspaceId, actor);
      if (role === undefined) return reject("not_found", "workspace not found");
      if (page.scope === "private" && !may(role, "privateSection")) return reject("forbidden", "guests have no Private section");
      return needParent(view, actor, page.workspaceId, page.scope, page.parentId, page.kind);
    }
    case "updatePage": {
      const edit = needEdit(view, actor, change.id);
      if (!edit.ok) return edit;
      if (change.title === undefined && change.icon === undefined && change.sortKey === undefined) return reject("invalid", "nothing to change");
      return view.page(change.id)!.trashedAt === null ? OK : reject("invalid", "restore the page before changing it");
    }
    case "trashPage": {
      const edit = needEdit(view, actor, change.id);
      if (!edit.ok) return edit;
      return view.page(change.id)!.trashedAt === null ? OK : reject("invalid", "the page is already in the trash");
    }
    case "restorePage": {
      const edit = needEdit(view, actor, change.id);
      if (!edit.ok) return edit;
      const page = view.page(change.id)!;
      if (page.trashedAt === null) return reject("invalid", "the page isn't in the trash");
      const parent = page.parentId === null ? undefined : view.page(page.parentId);
      return parent?.trashedAt ? reject("invalid", "restore its parent first") : OK;
    }
    case "movePage": {
      const edit = needEdit(view, actor, change.id);
      if (!edit.ok) return edit;
      const page = view.page(change.id)!;
      if (page.trashedAt !== null) return reject("invalid", "restore the page before moving it");
      const scope = change.scope ?? page.scope;
      // A row stays in its database: it moves only with it.
      if (page.kind === "row" && (change.parentId !== page.parentId || scope !== page.scope)) return reject("invalid", "a row stays in its database");
      if (scope !== page.scope && !may(roleOf(view, page.workspaceId, actor), "privateSection")) return reject("forbidden", "guests have no Private section");
      if (scope === "private" && page.scope === "workspace") {
        const into = intoPrivate(view, actor, page.id);
        if (!into.ok) return into;
      }
      const parent = needParent(view, actor, page.workspaceId, scope, change.parentId, page.kind);
      if (!parent.ok) return parent;
      return change.parentId !== null && isWithin(view, change.parentId, page.id) ? reject("cycle", "a page can't move under itself") : OK;
    }
    case "deletePage": {
      const page = view.page(change.id);
      // A Private page is readable by its owner alone, so passing this check makes the actor its owner.
      if (!page || pageAccess(view, actor, change.id) === "none") return NOT_FOUND(change.id);
      if (page.scope === "workspace" && !may(roleOf(view, page.workspaceId, actor), "deleteFromTrash")) return reject("forbidden", "only owners and admins delete pages for good");
      return page.trashedAt === null ? reject("invalid", "only pages in the trash can be deleted") : OK;
    }
    case "setShare": {
      const edit = needEdit(view, actor, change.pageId);
      if (!edit.ok) return edit;
      const page = view.page(change.pageId)!;
      if (!may(roleOf(view, page.workspaceId, actor), "share")) return reject("forbidden", "guests can't share pages");
      if (page.scope === "private") return reject("invalid", "move the page into the workspace before sharing it");
      // A guest shares a database whole (M3 question 1): a row shared alone would need row-only guests, after the beta.
      if (page.kind === "row" && change.level !== null) return reject("invalid", "share the row's database instead; a row isn't shared on its own");
      if (change.level !== null && roleOf(view, page.workspaceId, change.userId) === undefined) return reject("invalid", "share with members of this workspace; invite others first");
      return OK;
    }
    case "setRole": {
      const members = view.members(change.workspaceId);
      const verdict = roleChange(members, actor, change.userId, change.role);
      if (!verdict.ok) return verdict;
      const joining = change.role !== null && roleOf(view, change.workspaceId, change.userId) === undefined;
      if (joining && view.workspaceCount(change.userId) >= MAX_WORKSPACES_PER_USER) {
        return reject("too_large", `a person can be in at most ${MAX_WORKSPACES_PER_USER} workspaces`);
      }
      return keeping(view, actor, change);
    }
    case "createLink": {
      if (view.link(change.id)) return reject("invalid", `link ${change.id} already exists`);
      const edit = needEdit(view, actor, change.pageId);
      if (!edit.ok) return edit;
      const page = view.page(change.pageId)!;
      if (!may(roleOf(view, page.workspaceId, actor), "createLink")) return reject("forbidden", "guests can't make links");
      if (page.scope === "private") return reject("invalid", "move the page into the workspace before linking it");
      if (page.trashedAt !== null) return reject("invalid", "the page is in the trash");
      return view.linksEnabled(page.workspaceId) ? OK : reject("forbidden", "links are turned off in this workspace");
    }
    case "revokeLink": {
      const link = view.link(change.id);
      if (!link) return reject("not_found", `link ${change.id} not found`);
      const role = roleOf(view, link.workspaceId, actor);
      if (may(role, "switchLinks")) return OK;
      const access = pageAccess(view, actor, link.pageId);
      if (access === "none") return reject("not_found", `link ${change.id} not found`);
      return access === "edit" && may(role, "createLink") ? OK : reject("forbidden", "you can't revoke this link");
    }
    case "setLinks": {
      const role = roleOf(view, change.workspaceId, actor);
      if (role === undefined) return reject("not_found", "workspace not found");
      return may(role, "switchLinks") ? OK : reject("forbidden", "only owners and admins switch links");
    }
    case "renameWorkspace": {
      const role = roleOf(view, change.workspaceId, actor);
      if (role === undefined) return reject("not_found", "workspace not found");
      return may(role, "renameWorkspace") ? OK : reject("forbidden", "only owners and admins rename a workspace");
    }
  }
}

/**
 * The world after an authorized change. `now` stamps the trash: trashing a page stamps it and every
 * untrashed page under it alike, and restoring brings back the pages with the same stamp, as M1 does.
 * `view` must read `world`; a caller that already holds one passes it, saving a pass over every page.
 */
export function applyChange(world: World, actor: string, change: Change, now: string, view: AccessView = viewOf(world)): World {
  // Only the pages this change touches; the rest are shared with `world` (pagemap.ts).
  const edits = new Map<string, Page | null>();
  const pageOf = (id: string): Page | undefined => (edits.has(id) ? (edits.get(id) ?? undefined) : world.pages.get(id));
  let shares: readonly Share[] = world.shares;
  let members: readonly Member[] = world.members;
  const links = new Map(world.links);
  const linksOff = new Set(world.linksOff);
  let renamed = world.renamed;
  const edit = (id: string, patch: Partial<Page>): void => void edits.set(id, { ...pageOf(id)!, ...patch });

  switch (change.kind) {
    case "createPage": {
      const p = change.page;
      edits.set(p.id, {
        id: p.id,
        workspaceId: p.workspaceId,
        scope: p.scope,
        ownerId: p.scope === "private" ? actor : null,
        createdBy: actor,
        parentId: p.parentId,
        title: p.title,
        icon: p.icon ?? null,
        sortKey: p.sortKey,
        trashedAt: null,
        ...(p.kind === undefined || p.kind === "page" ? {} : { kind: p.kind }),
      });
      break;
    }
    case "updatePage": {
      const patch: { -readonly [K in keyof Page]?: Page[K] } = {};
      if (change.title !== undefined) patch.title = change.title;
      if (change.icon !== undefined) patch.icon = change.icon;
      if (change.sortKey !== undefined) patch.sortKey = change.sortKey;
      edit(change.id, patch);
      break;
    }
    case "trashPage":
      for (const id of subtree(view, change.id)) if (pageOf(id)!.trashedAt === null) edit(id, { trashedAt: now });
      break;
    case "restorePage": {
      const stamp = pageOf(change.id)!.trashedAt;
      for (const id of subtree(view, change.id)) if (pageOf(id)!.trashedAt === stamp) edit(id, { trashedAt: null });
      break;
    }
    case "movePage": {
      edit(change.id, { parentId: change.parentId });
      const scope = change.scope ?? world.pages.get(change.id)!.scope;
      // authorize has made sure a page moving into Private has no shares or live links. Its revoked links go, so
      // the workspace's list of links never names a page in someone's Private section.
      if (scope !== world.pages.get(change.id)!.scope) {
        const ids = new Set(subtree(view, change.id));
        for (const id of ids) edit(id, { scope, ownerId: scope === "private" ? actor : null });
        if (scope === "private") for (const l of [...links.values()]) if (ids.has(l.pageId)) links.delete(l.id);
      }
      break;
    }
    case "deletePage": {
      const ids = new Set(subtree(view, change.id));
      for (const id of ids) edits.set(id, null);
      shares = shares.filter((s) => !ids.has(s.pageId));
      for (const l of [...links.values()]) if (ids.has(l.pageId)) links.delete(l.id);
      break;
    }
    case "setShare":
      shares = shares.filter((s) => s.pageId !== change.pageId || s.userId !== change.userId);
      if (change.level !== null) shares = [...shares, { pageId: change.pageId, userId: change.userId, level: change.level }];
      break;
    case "setRole": {
      // Removed members keep their row and their shares, so re-adding them restores the same access.
      const old = members.find((m) => m.workspaceId === change.workspaceId && m.userId === change.userId);
      const rest = members.filter((m) => m !== old);
      if (change.role === null) members = old ? [...rest, { ...old, removed: true }] : rest;
      else members = [...rest, { workspaceId: change.workspaceId, userId: change.userId, role: change.role, removed: false }];
      // Their links end with their right to make them, for good: re-adding them doesn't bring the tokens back.
      if (losesLinks(change.role)) {
        for (const l of links.values()) {
          if (l.revoked || l.workspaceId !== change.workspaceId || l.createdBy !== change.userId) continue;
          links.set(l.id, change.keepLinks?.includes(l.id) ? { ...l, createdBy: actor } : { ...l, revoked: true });
        }
      }
      break;
    }
    case "createLink": {
      const page = pageOf(change.pageId)!;
      const link: Link = { id: change.id, pageId: page.id, workspaceId: page.workspaceId, createdBy: actor, revoked: false };
      links.set(link.id, link);
      break;
    }
    case "revokeLink":
      links.set(change.id, { ...links.get(change.id)!, revoked: true });
      break;
    case "setLinks":
      if (change.enabled) linksOff.delete(change.workspaceId);
      else linksOff.add(change.workspaceId);
      break;
    case "renameWorkspace":
      renamed = new Map(renamed).set(change.workspaceId, change.name);
      break;
  }
  return { pages: PageMap.of(world.pages, edits), shares, members, links, linksOff, renamed };
}

/**
 * The pages whose guest rows a change can alter, read from the world before it. Recomputing exactly
 * these (guestRowsFor, guestUpdate) keeps the guest table equal to the oracle.
 */
export function affectedPages(view: AccessView, change: Change): string[] {
  switch (change.kind) {
    case "createPage":
      return [change.page.id];
    case "updatePage":
      return [change.id];
    case "trashPage":
    case "restorePage":
    case "movePage":
    case "deletePage":
      return subtree(view, change.id);
    case "setShare":
      return subtree(view, change.pageId);
    case "setRole":
      return [...new Set(view.sharedWith(change.userId, change.workspaceId).flatMap((id) => subtree(view, id)))];
    case "createLink":
    case "revokeLink":
    case "setLinks":
    case "renameWorkspace":
      return [];
  }
}

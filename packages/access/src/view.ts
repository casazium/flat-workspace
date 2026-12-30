import { NotRead, PageMap } from "./pagemap.ts";
import type { Link, Member, Page, Role, Share } from "./types.ts";

/**
 * What the rules need to read. The server implements it over the rows it loads under the workspace's
 * access lock; tests and the oracle use `viewOf` over an in-memory world.
 */
export interface AccessView {
  page(id: string): Page | undefined;
  /** Ids of the pages whose parent is `id`. */
  children(id: string): readonly string[];
  /** One workspace's membership rows, removed members included. */
  members(workspaceId: string): readonly Member[];
  sharesOn(pageId: string): readonly Share[];
  /** Ids of the pages in `workspaceId` shared with `userId`. */
  sharedWith(userId: string, workspaceId: string): readonly string[];
  link(id: string): Link | undefined;
  /** The links to `pageId`, revoked ones included. */
  linksOn(pageId: string): readonly Link[];
  linksEnabled(workspaceId: string): boolean;
  /** How many workspaces `userId` is a current member of. */
  workspaceCount(userId: string): number;
}

/** A current member's role, or undefined for someone who isn't one (never was, or was removed). */
export const roleOf = (view: AccessView, workspaceId: string, userId: string): Role | undefined =>
  view.members(workspaceId).find((m) => m.userId === userId && !m.removed)?.role;

/** Every row access depends on, held in memory. */
export type World = {
  readonly pages: ReadonlyMap<string, Page>;
  readonly shares: readonly Share[];
  readonly members: readonly Member[];
  readonly links: ReadonlyMap<string, Link>;
  /** Workspaces whose owners or admins turned read-only links off. */
  readonly linksOff: ReadonlySet<string>;
  /** New names given to workspaces since the rows were loaded: nothing about access depends on one. */
  readonly renamed: ReadonlyMap<string, string>;
};

export function makeWorld(parts: { pages?: readonly Page[]; shares?: readonly Share[]; members?: readonly Member[]; links?: readonly Link[]; linksOff?: readonly string[] } = {}): World {
  return {
    pages: new Map((parts.pages ?? []).map((p) => [p.id, p])),
    shares: parts.shares ?? [],
    members: parts.members ?? [],
    links: new Map((parts.links ?? []).map((l) => [l.id, l])),
    linksOff: new Set(parts.linksOff ?? []),
    renamed: new Map(),
  };
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * An AccessView over a world, with its indexes built once. Where the world holds only some of the pages (PageMap's
 * partial maps), it throws NotRead for a page that wasn't looked for, for the pages under one, and for the pages shared
 * with someone: it can't know them all. People, shares and links are always all there.
 */
export function viewOf(world: World): AccessView {
  const partial = PageMap.isPartial(world.pages);
  const children = new Map<string, string[]>();
  if (!partial) for (const p of world.pages.values()) if (p.parentId !== null) push(children, p.parentId, p.id);
  const members = new Map<string, Member[]>();
  const counts = new Map<string, number>();
  for (const m of world.members) {
    push(members, m.workspaceId, m);
    if (!m.removed) counts.set(m.userId, (counts.get(m.userId) ?? 0) + 1);
  }
  const shares = new Map<string, Share[]>();
  const byUser = new Map<string, string[]>();
  for (const s of world.shares) {
    push(shares, s.pageId, s);
    if (partial) continue;
    const page = world.pages.get(s.pageId);
    if (page) push(byUser, `${s.userId}\u0000${page.workspaceId}`, s.pageId);
  }
  const links = new Map<string, Link[]>();
  for (const l of world.links.values()) push(links, l.pageId, l);
  const unread = (what: string): never => {
    throw new NotRead(`${what} were asked for, and only some pages were read`);
  };
  return {
    page: (id) => world.pages.get(id),
    children: partial ? () => unread("the pages under one") : (id) => children.get(id) ?? [],
    members: (workspaceId) => members.get(workspaceId) ?? [],
    sharesOn: (pageId) => shares.get(pageId) ?? [],
    sharedWith: partial ? () => unread("the pages shared with someone") : (userId, workspaceId) => byUser.get(`${userId}\u0000${workspaceId}`) ?? [],
    link: (id) => world.links.get(id),
    linksOn: (pageId) => links.get(pageId) ?? [],
    linksEnabled: (workspaceId) => !world.linksOff.has(workspaceId),
    workspaceCount: (userId) => counts.get(userId) ?? 0,
  };
}

/**
 * The view of `next`, the world `change` made from the one `view` reads (applyChange). A change to a page's
 * title, icon or sort key moves no index: children are keyed by parent, shares by page and workspace, and
 * the rest by member and link. So only page lookups move to the new world, and the indexes aren't built
 * again, which keeps an upload of many renames from passing over every page once each (M2 PR 11d).
 */
export function viewAfter(view: AccessView, next: World, change: { readonly kind: string }): AccessView {
  return change.kind === "updatePage" ? { ...view, page: (id) => next.pages.get(id) } : viewOf(next);
}

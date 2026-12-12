import { sortRows } from "./guest.ts";
import { LEVELS, type GuestRow, type Level, type Page, type Share } from "./types.ts";
import type { World } from "./view.ts";

/**
 * The guest table computed from scratch, for tests only. It shares no walk with guest.ts: guest.ts goes
 * up from each page through its ancestors, this goes down from every top-level page carrying the levels
 * inherited so far. Both say: a guest sees a workspace page if it or an ancestor is shared with them, at
 * the highest level shared on the way (edit beats view); Private pages are never visible to guests; only
 * current members whose role in the page's workspace is "guest" get rows.
 */
export function oracleGuestRows(world: World): GuestRow[] {
  const guests = new Set(world.members.filter((m) => m.role === "guest" && !m.removed).map((m) => `${m.workspaceId}\u0000${m.userId}`));
  const below = new Map<string | null, Page[]>();
  for (const page of world.pages.values()) below.set(page.parentId, [...(below.get(page.parentId) ?? []), page]);
  const sharesOn = new Map<string, Share[]>();
  for (const s of world.shares) sharesOn.set(s.pageId, [...(sharesOn.get(s.pageId) ?? []), s]);

  const out: GuestRow[] = [];
  const visit = (page: Page, inherited: ReadonlyMap<string, Level>): void => {
    const here = new Map(inherited);
    for (const s of sharesOn.get(page.id) ?? []) {
      if (!guests.has(`${page.workspaceId}\u0000${s.userId}`)) continue;
      const now = here.get(s.userId);
      if (now === undefined || LEVELS.indexOf(s.level) > LEVELS.indexOf(now)) here.set(s.userId, s.level);
    }
    // A database's rows reach its guests with the database (M3 PR 6a), not as rows of their own.
    if (page.scope === "workspace" && page.kind !== "row") {
      for (const [userId, level] of here) {
        out.push({ userId, pageId: page.id, workspaceId: page.workspaceId, level, title: page.title, icon: page.icon, parentId: page.parentId, sortKey: page.sortKey, trashedAt: page.trashedAt });
      }
    }
    for (const child of below.get(page.id) ?? []) visit(child, here);
  };
  for (const root of below.get(null) ?? []) visit(root, new Map());
  return sortRows(out);
}

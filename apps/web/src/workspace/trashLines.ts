import type { TrashedPage } from "../rows/queries.ts";
import { pageTitle } from "./tree.ts";

/** What the trash lists: a page, and the page it was in while that is still there. */
export type TrashLine = { page: TrashedPage; where: string | null };

/**
 * The trash as its screen lists it (decision 0131), in the order given. The query has left out what is inside another
 * page in the trash. Left out here is what's inside a page restored on this device, until the server has brought it
 * back too and that has reached the device: with `restoring`, restores the server hasn't heard of, and `restored`, when
 * each page put back since the app opened had gone. What went at that moment comes back with it; what went earlier has
 * a line of its own then. `live`: every page the reader has.
 */
export function trashLines(trash: readonly TrashedPage[], live: readonly { id: string; title: string; parentId: string | null }[], restoring: ReadonlySet<string>, restored: ReadonlyMap<string, string | null> = new Map()): TrashLine[] {
  const there = new Map(live.map((p) => [p.id, p]));
  const comingBack = (page: TrashedPage): boolean => {
    const seen = new Set<string>();
    for (let at = page.parentId; at !== null && !seen.has(at); at = there.get(at)?.parentId ?? null) {
      if (restoring.has(at) || (restored.has(at) && restored.get(at) === page.trashedAt)) return true;
      seen.add(at);
    }
    return false;
  };
  return trash
    .filter((page) => !comingBack(page))
    .map((page) => {
      const parent = page.parentId === null ? undefined : there.get(page.parentId);
      return { page, where: parent === undefined ? null : pageTitle(parent) };
    });
}

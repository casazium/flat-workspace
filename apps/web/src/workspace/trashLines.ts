import type { Inside, TrashedPage } from "../rows/queries.ts";
import { pageTitle } from "./tree.ts";

/** What the trash lists: a page, and the page it was in while that is still there. */
export type TrashLine = { page: TrashedPage; where: string | null };

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
/** What is in a page or the trash, by kind: "14 pages, 1 database and 230 rows"; null when there's nothing. */
export function insideWords({ pages, tables, rows }: Inside): string | null {
  const parts = [pages > 0 ? count(pages, "page", "pages") : null, tables > 0 ? count(tables, "database", "databases") : null, rows > 0 ? count(rows, "row", "rows") : null].filter((p) => p !== null);
  return parts.length === 0 ? null : parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
}

/**
 * The trash as its screen lists it (decision 0131), in the order given. The query has left out what is inside another
 * page in the trash. Left out here is what's inside a page restored on this device, until the server has brought it
 * back too and that has reached the device: with `restoring`, restores the server hasn't heard of, and `restored`, when
 * each page put back since the app opened had gone. What went at that moment comes back with it; what went earlier has
 * a line of its own then. `live`: every page the reader has. `deleted`: those deleted for good since the app opened,
 * whose rows may still be on the device.
 */
export function trashLines(trash: readonly TrashedPage[], live: readonly { id: string; title: string; parentId: string | null }[], restoring: ReadonlySet<string>, restored: ReadonlyMap<string, ReadonlySet<string>> = new Map(), deleted: ReadonlySet<string> = new Set()): TrashLine[] {
  const there = new Map(live.map((p) => [p.id, p]));
  const comingBack = (page: TrashedPage): boolean => {
    const seen = new Set<string>();
    for (let at = page.parentId; at !== null && !seen.has(at); at = there.get(at)?.parentId ?? null) {
      if (restoring.has(at) || (page.trashedAt !== null && restored.get(at)?.has(page.trashedAt) === true)) return true;
      seen.add(at);
    }
    return false;
  };
  return trash
    .filter((page) => !deleted.has(page.id) && !comingBack(page))
    .map((page) => {
      const parent = page.parentId === null ? undefined : there.get(page.parentId);
      return { page, where: parent === undefined ? null : pageTitle(parent) };
    });
}

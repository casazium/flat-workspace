import type { Page } from "./api.ts";
import { pageTree } from "./tree.ts";

type Listed = Pick<Page, "id" | "parentId">;

/** The pages that aren't `id` or under it: it was just moved to the trash, and the device's list may still hold it. */
export function without<P extends Listed>(pages: readonly P[], id: string | null): P[] {
  if (id === null) return [...pages];
  const parents = new Map(pages.map((p) => [p.id, p.parentId]));
  const under = (page: string): boolean => {
    const seen = new Set<string>();
    for (let at: string | null | undefined = page; at != null && !seen.has(at); at = parents.get(at)) {
      if (at === id) return true;
      seen.add(at);
    }
    return false;
  };
  return pages.filter((p) => !under(p.id));
}

/**
 * The page the workspace opens on (decision 0124): the last one opened here that is still listed, or else, once every
 * page has arrived, the first in the workspace, then in Private. Null while there is none to open.
 */
export function landingPage(recent: readonly string[], pages: readonly Page[], privatePages: readonly Page[], all: boolean): string | null {
  const listed = new Set([...pages, ...privatePages].map((p) => p.id));
  const last = recent.find((id) => listed.has(id));
  if (last !== undefined) return last;
  return all ? (pageTree([...pages])[0]?.page.id ?? pageTree([...privatePages])[0]?.page.id ?? null) : null;
}

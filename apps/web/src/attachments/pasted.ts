/**
 * Files pasted on a page that don't have a copy of their own there yet (decision 0160), remembered on this device by
 * page: someone may paste a picture and leave before the server answers, or paste it offline and close the page. The
 * page finishes them when it is next opened here. Only ids are kept, and signing out forgets them.
 */
export const PASTED_KEY = "fw-pasted";
/** Pages remembered, the latest first: more than anyone leaves unfinished, and a bound on what a device keeps. */
export const MAX_PAGES = 50;
export const MAX_FILES = 500;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
function browserStorage(): Store | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

type Entry = [page: string, files: string[]];
/** What is kept, or nothing when it can't be read or isn't what was written. */
function read(store: Store | null): Entry[] {
  try {
    const kept: unknown = JSON.parse(store?.getItem(PASTED_KEY) ?? "[]");
    if (!Array.isArray(kept)) return [];
    return kept.filter((e): e is Entry => Array.isArray(e) && typeof e[0] === "string" && Array.isArray(e[1]) && e[1].every((id: unknown) => typeof id === "string"));
  } catch {
    return [];
  }
}

export type PastedFiles = { list(): readonly string[]; add(ids: readonly string[]): void; done(id: string): void };

/**
 * One page's unfinished files. Each change starts from what is kept now, since the page may be open in another tab. A
 * device that keeps nothing only forgets them.
 */
export function pastedOn(pageId: string, store: Store | null = browserStorage()): PastedFiles {
  const list = () => read(store).find(([page]) => page === pageId)?.[1] ?? [];
  const keep = (ids: string[]) => {
    const others = read(store).filter(([page]) => page !== pageId);
    const all: Entry[] = ids.length === 0 ? others : [[pageId, ids.slice(0, MAX_FILES)], ...others];
    try {
      if (all.length === 0) store?.removeItem(PASTED_KEY);
      else store?.setItem(PASTED_KEY, JSON.stringify(all.slice(0, MAX_PAGES)));
    } catch {
      // Full or blocked storage.
    }
  };
  return {
    list,
    add: (ids) => keep([...new Set([...list(), ...ids])]),
    done: (id) => keep(list().filter((other) => other !== id)),
  };
}

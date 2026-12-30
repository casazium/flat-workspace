import type { Page } from "./types.ts";

/**
 * The rules asked for something a partial map (`PageMap.partial`) never looked for. It must reach whoever read the
 * pages, who then reads all of them: taken for "there is no such page", it could give a wrong permission.
 */
export class NotRead extends Error {
  override name = "NotRead";
}

/**
 * The pages after a change, sharing every page it didn't change with the map before it (M2 PR 11d). A
 * change used to copy the whole map, so an upload of 1,000 renames in a 10,000-page workspace copied ten
 * million entries, and its time grew with the workspace's size times the upload's. Each map here holds
 * the pages changed since the last full copy, over that copy; once those reach an eighth of it (and at
 * least 64), the next change makes a full copy again. Lookups stay one step deep however many changes
 * are chained, and a map reads, counts and iterates exactly as the full copy would, in the same order.
 *
 * A partial map (decision 0187) holds some of a workspace's pages, and knows which ids were looked for. It answers for
 * those, and for pages set or deleted since. Asked for any other, or for all of them, it throws NotRead; so do the maps
 * made from it, however many changes later. It also knows the pages whose children were all read (decision 0190): those
 * can be found among the pages held, whatever moved since, as a page can only be moved, made or deleted once it is known.
 */
export class PageMap implements ReadonlyMap<string, Page> {
  /** The last full copy. */
  readonly #root: ReadonlyMap<string, Page>;
  /** Pages changed since, in the order first changed; null for a page deleted from the root. */
  readonly #edits: ReadonlyMap<string, Page | null>;
  readonly #size: number;
  /** The ids looked for, in a partial map; null in one that holds every page. */
  readonly #asked: ReadonlySet<string> | null;
  /** In a partial map, the ids whose children were all read: the same in every map made from it. */
  readonly #under: ReadonlySet<string>;

  private constructor(root: ReadonlyMap<string, Page>, edits: ReadonlyMap<string, Page | null>, asked: ReadonlySet<string> | null, under: ReadonlySet<string>) {
    this.#root = root;
    this.#edits = edits;
    this.#asked = asked;
    this.#under = under;
    let size = root.size;
    for (const [id, page] of edits) {
      if (root.has(id)) size -= page === null ? 1 : 0;
      else size += page === null ? 0 : 1;
    }
    this.#size = size;
  }

  /**
   * The pages found when `asked` were looked for. An id that was asked for and isn't among them is a page that doesn't
   * exist, and so has none under it. `under`: pages whose children are all among those found.
   */
  static partial(found: readonly Page[], asked: Iterable<string>, under: Iterable<string> = []): PageMap {
    const root = new Map(found.map((p) => [p.id, p]));
    const ids = new Set(asked);
    return new PageMap(root, new Map(), ids, new Set([...under, ...[...ids].filter((id) => !root.has(id))]));
  }

  /**
   * The pages under each page, by parent, for a map that holds only some; null for one that holds every page. Asked for
   * the children of a page whose children weren't all read, it throws.
   */
  static childrenIn(pages: ReadonlyMap<string, Page>): ((id: string) => readonly string[]) | null {
    if (!(pages instanceof PageMap) || pages.#asked === null) return null;
    const under = pages.#under;
    // Made when first asked for: most changes never ask, and a view is made after each.
    let index: Map<string, string[]> | null = null;
    const indexed = (): Map<string, string[]> => {
      const children = new Map<string, string[]>();
      for (const [id, { parentId }] of pages.#held()) {
        if (parentId === null || !under.has(parentId)) continue;
        const list = children.get(parentId);
        if (list) list.push(id);
        else children.set(parentId, [id]);
      }
      return children;
    };
    return (id) => {
      if (!under.has(id)) throw new NotRead("the pages under one were asked for, and not all of them were read");
      return (index ??= indexed()).get(id) ?? [];
    };
  }

  /** Whether `pages` holds only some of the workspace's pages. */
  static isPartial(pages: ReadonlyMap<string, Page>): boolean {
    return pages instanceof PageMap && pages.#asked !== null;
  }

  get size(): number {
    this.#whole();
    return this.#size;
  }

  /** Throws in a partial map: how many pages there are, or which, is more than it knows. */
  #whole(): void {
    if (this.#asked !== null) throw new NotRead("all pages were asked for, and only some were read");
  }

  /**
   * `base` with `edits` made, in order: a page to set, or null to delete one. `base` is left as it was.
   * Deleting a page that isn't there changes nothing, as `Map.delete` doesn't.
   */
  static of(base: ReadonlyMap<string, Page>, edits: ReadonlyMap<string, Page | null>): ReadonlyMap<string, Page> {
    if (edits.size === 0) return base;
    const root = base instanceof PageMap ? base.#root : base;
    const asked = base instanceof PageMap ? base.#asked : null;
    const under = base instanceof PageMap ? base.#under : new Set<string>();
    const merged = new Map(base instanceof PageMap ? base.#edits : []);
    for (const [id, page] of edits) {
      // A page deleted and made again goes last, as in a Map, which an overlay keeping root order can't do.
      if (page !== null && merged.get(id) === null) return PageMap.#copy(base, edits);
      // In a partial map it leaves one: that it is gone is known, and otherwise wouldn't be.
      if (page === null && !root.has(id) && asked === null) merged.delete(id);
      else merged.set(id, page);
    }
    return merged.size > Math.max(64, root.size / 8) ? PageMap.#copy(base, edits) : new PageMap(root, merged, asked, under);
  }

  static #copy(base: ReadonlyMap<string, Page>, edits: ReadonlyMap<string, Page | null>): ReadonlyMap<string, Page> {
    const pages = new Map(base instanceof PageMap ? base.#held() : base);
    for (const [id, page] of edits) {
      if (page === null) pages.delete(id);
      else pages.set(id, page);
    }
    if (!(base instanceof PageMap) || base.#asked === null) return pages;
    // Pages set or deleted since they were read are known too, and the copy no longer says which those were.
    return new PageMap(pages, new Map(), new Set([...base.#asked, ...base.#edits.keys(), ...edits.keys()]), base.#under);
  }

  get(id: string): Page | undefined {
    if (this.#edits.has(id)) return this.#edits.get(id) ?? undefined;
    const page = this.#root.get(id);
    if (page === undefined && this.#asked !== null && !this.#asked.has(id)) throw new NotRead("a page was asked for that was never looked for");
    return page;
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  entries(): MapIterator<[string, Page]> {
    this.#whole();
    return this.#held();
  }

  /** The pages held, which in a partial map aren't all there are. */
  *#held(): MapIterator<[string, Page]> {
    for (const [id, page] of this.#root) {
      const now = this.#edits.has(id) ? this.#edits.get(id)! : page;
      if (now !== null) yield [id, now];
    }
    for (const [id, page] of this.#edits) if (page !== null && !this.#root.has(id)) yield [id, page];
  }

  *keys(): MapIterator<string> {
    for (const [id] of this.entries()) yield id;
  }

  *values(): MapIterator<Page> {
    for (const [, page] of this.entries()) yield page;
  }

  [Symbol.iterator](): MapIterator<[string, Page]> {
    return this.entries();
  }

  forEach(callback: (page: Page, id: string, map: ReadonlyMap<string, Page>) => void, thisArg?: unknown): void {
    for (const [id, page] of this.entries()) callback.call(thisArg, page, id, this);
  }
}

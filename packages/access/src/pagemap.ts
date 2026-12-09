import type { Page } from "./types.ts";

/**
 * The pages after a change, sharing every page it didn't change with the map before it (M2 PR 11d). A
 * change used to copy the whole map, so an upload of 1,000 renames in a 10,000-page workspace copied ten
 * million entries, and its time grew with the workspace's size times the upload's. Each map here holds
 * the pages changed since the last full copy, over that copy; once those reach an eighth of it (and at
 * least 64), the next change makes a full copy again. Lookups stay one step deep however many changes
 * are chained, and a map reads, counts and iterates exactly as the full copy would, in the same order.
 */
export class PageMap implements ReadonlyMap<string, Page> {
  /** The last full copy. */
  readonly #root: ReadonlyMap<string, Page>;
  /** Pages changed since, in the order first changed; null for a page deleted from the root. */
  readonly #edits: ReadonlyMap<string, Page | null>;
  readonly size: number;

  private constructor(root: ReadonlyMap<string, Page>, edits: ReadonlyMap<string, Page | null>) {
    this.#root = root;
    this.#edits = edits;
    let size = root.size;
    for (const [id, page] of edits) {
      if (page === null) size--;
      else if (!root.has(id)) size++;
    }
    this.size = size;
  }

  /**
   * `base` with `edits` made, in order: a page to set, or null to delete one. `base` is left as it was.
   * Deleting a page that isn't there changes nothing, as `Map.delete` doesn't.
   */
  static of(base: ReadonlyMap<string, Page>, edits: ReadonlyMap<string, Page | null>): ReadonlyMap<string, Page> {
    if (edits.size === 0) return base;
    const root = base instanceof PageMap ? base.#root : base;
    const merged = new Map(base instanceof PageMap ? base.#edits : []);
    for (const [id, page] of edits) {
      // A page deleted and made again goes last, as in a Map, which an overlay keeping root order can't do.
      if (page !== null && merged.get(id) === null) return PageMap.#copy(base, edits);
      if (page === null && !root.has(id)) merged.delete(id);
      else merged.set(id, page);
    }
    return merged.size > Math.max(64, root.size / 8) ? PageMap.#copy(base, edits) : new PageMap(root, merged);
  }

  static #copy(base: ReadonlyMap<string, Page>, edits: ReadonlyMap<string, Page | null>): Map<string, Page> {
    const pages = new Map(base);
    for (const [id, page] of edits) {
      if (page === null) pages.delete(id);
      else pages.set(id, page);
    }
    return pages;
  }

  get(id: string): Page | undefined {
    return this.#edits.has(id) ? (this.#edits.get(id) ?? undefined) : this.#root.get(id);
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  *entries(): MapIterator<[string, Page]> {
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

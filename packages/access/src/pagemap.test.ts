import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { NotRead, PageMap } from "./pagemap.ts";
import type { Page } from "./types.ts";

/**
 * The shared page map (M2 PR 11d): chained changes read, count and iterate exactly as full copies of a Map
 * would, in the same order, leave every earlier map as it was, and fold into a full copy once they grow.
 */
const page = (id: string, title = id): Page => ({ id, workspaceId: "w", scope: "workspace", ownerId: null, createdBy: null, parentId: null, title, icon: null, sortKey: "a", trashedAt: null });
const mapOf = (...ids: string[]) => new Map(ids.map((id) => [id, page(id)]));
type Edit = [string, string | null];
const editsOf = (list: readonly Edit[]) => new Map(list.map(([id, title]): [string, Page | null] => [id, title === null ? null : page(id, title)]));
/** What a Map would hold after the same edits, the way applyChange used to make it. */
function copied(base: ReadonlyMap<string, Page>, edits: ReadonlyMap<string, Page | null>): Map<string, Page> {
  const out = new Map(base);
  for (const [id, p] of edits) {
    if (p === null) out.delete(id);
    else out.set(id, p);
  }
  return out;
}
/** Everything a reader can see of a map, through every way of reading it. */
function seen(map: ReadonlyMap<string, Page>, ids: readonly string[]) {
  const each: string[] = [];
  map.forEach((p, id, self) => each.push(`${id}=${p.title}${self === map ? "" : "!"}`));
  return {
    size: map.size,
    entries: [...map.entries()].map(([id, p]) => `${id}=${p.title}`),
    iterated: [...map].map(([id, p]) => `${id}=${p.title}`),
    keys: [...map.keys()],
    values: [...map.values()].map((p) => p.title),
    each,
    got: ids.map((id) => map.get(id)?.title ?? null),
    has: ids.map((id) => map.has(id)),
  };
}

describe("positive", () => {
  it("reads a changed page, a new page last, and leaves out a deleted one, keeping the others in place", () => {
    const base = mapOf("a", "b", "c");
    const next = PageMap.of(base, editsOf([["b", "B"], ["n", "N"], ["a", null]]));
    expect(seen(next, ["a", "b", "n", "z"])).toEqual(seen(copied(base, editsOf([["b", "B"], ["n", "N"], ["a", null]])), ["a", "b", "n", "z"]));
    expect([...next.keys()]).toEqual(["b", "c", "n"]);
    expect(next.size).toBe(3);
  });

  it("leaves every earlier map as it was", () => {
    const base = mapOf("a", "b");
    const one = PageMap.of(base, editsOf([["a", "A1"]]));
    const two = PageMap.of(one, editsOf([["a", "A2"], ["b", null]]));
    expect(seen(base, ["a", "b"]).got).toEqual(["a", "b"]);
    expect(seen(one, ["a", "b"]).got).toEqual(["A1", "b"]);
    expect(seen(two, ["a", "b"]).got).toEqual(["A2", null]);
  });

  it("matches a Map through any chain of changes, small or large enough to fold", () => {
    const id = fc.constantFrom(...Array.from({ length: 90 }, (_, i) => `p${i}`));
    const edit = fc.tuple(id, fc.option(fc.constantFrom("x", "y", "z"), { nil: null }));
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 80 }), fc.array(fc.array(edit, { maxLength: 12 }), { maxLength: 40 }), (start, batches) => {
        const ids = Array.from({ length: 90 }, (_, i) => `p${i}`);
        let shared: ReadonlyMap<string, Page> = mapOf(...ids.slice(0, start));
        let plain = new Map(shared);
        for (const batch of batches) {
          const edits = editsOf(batch);
          shared = PageMap.of(shared, edits);
          plain = copied(plain, edits);
          expect(seen(shared, ids)).toEqual(seen(plain, ids));
        }
      }),
      { numRuns: 300 },
    );
    // Under 0.3 s locally; shared CI runners can be 20-35 times slower, so it gets the property tests' limit.
  }, 120_000);
});

describe("negative", () => {
  it("gives back the same map for no changes, and changes nothing deleting a page that isn't there", () => {
    const base = mapOf("a");
    expect(PageMap.of(base, new Map())).toBe(base);
    const next = PageMap.of(base, editsOf([["gone", null]]));
    expect(seen(next, ["a", "gone"])).toEqual(seen(base, ["a", "gone"]));
  });

  it("puts a page deleted and made again last, as a Map does, not back where it was", () => {
    const base = mapOf("a", "b", "c");
    const deleted = PageMap.of(base, editsOf([["a", null]]));
    const again = PageMap.of(deleted, editsOf([["a", "A"]]));
    expect([...again.keys()]).toEqual(["b", "c", "a"]);
    // A page made and deleted within the changes since the last copy leaves no trace, and made again goes last too.
    const made = PageMap.of(base, editsOf([["n", "N"]]));
    const unmade = PageMap.of(made, editsOf([["n", null]]));
    expect(seen(unmade, ["n"])).toEqual(seen(base, ["n"]));
    expect([...PageMap.of(PageMap.of(unmade, editsOf([["m", "M"]])), editsOf([["n", "N2"]])).keys()]).toEqual(["a", "b", "c", "m", "n"]);
  });
});

describe("edge cases", () => {
  it("folds into a plain Map once the changes pass 64, or an eighth of a large map, and not before", () => {
    const small = mapOf("a");
    let at: ReadonlyMap<string, Page> = small;
    for (let i = 0; i < 64; i++) at = PageMap.of(at, editsOf([[`n${i}`, "t"]]));
    expect(at).toBeInstanceOf(PageMap);
    at = PageMap.of(at, editsOf([["n64", "t"]]));
    expect(at).not.toBeInstanceOf(PageMap);
    expect(at.size).toBe(66);

    const large = mapOf(...Array.from({ length: 1_600 }, (_, i) => `p${i}`));
    let big: ReadonlyMap<string, Page> = large;
    for (let i = 0; i < 200; i++) big = PageMap.of(big, editsOf([[`p${i}`, "t"]]));
    expect(big).toBeInstanceOf(PageMap);
    big = PageMap.of(big, editsOf([["p200", "t"]]));
    expect(big).not.toBeInstanceOf(PageMap);
    expect(big.size).toBe(1_600);
    expect([...big.keys()].slice(0, 2)).toEqual(["p0", "p1"]);
  });

  it("chains from a folded map again, and reads an empty map and a map emptied of every page", () => {
    const empty = new Map<string, Page>();
    const one = PageMap.of(empty, editsOf([["a", "A"]]));
    expect(seen(one, ["a"])).toEqual({ size: 1, entries: ["a=A"], iterated: ["a=A"], keys: ["a"], values: ["A"], each: ["a=A"], got: ["A"], has: [true] });
    const none = PageMap.of(mapOf("a", "b"), editsOf([["a", null], ["b", null]]));
    expect(seen(none, ["a", "b"])).toEqual({ size: 0, entries: [], iterated: [], keys: [], values: [], each: [], got: [null, null], has: [false, false] });
  });

  it("passes forEach's this, and Unicode ids through unchanged", () => {
    const next = PageMap.of(mapOf("ü"), editsOf([["🧪", "t"]]));
    const seenThis: unknown[] = [];
    const context = { tag: 1 };
    next.forEach(function (this: unknown) {
      seenThis.push(this);
    }, context);
    expect(seenThis).toEqual([context, context]);
    expect([...next.keys()]).toEqual(["ü", "🧪"]);
  });
});

/** Some of a workspace's pages (decision 0187): "a" and "b" exist, "none" was looked for and doesn't. */
const some = () => PageMap.partial([page("a", "a"), page("b", "b")], ["a", "b", "none"]);
const missing = (read: () => unknown) => expect(read).toThrow(NotRead);

describe("positive: a partial map", () => {
  it("answers for the pages looked for, found or not, and for those set or deleted since", () => {
    const at = PageMap.of(some(), editsOf([["n", "N"], ["b", null], ["a", "A"]]));
    expect(["a", "b", "n", "none"].map((id) => at.get(id)?.title)).toEqual(["A", undefined, "N", undefined]);
    expect(["a", "b", "n", "none"].map((id) => at.has(id))).toEqual([true, false, true, false]);
    expect(PageMap.isPartial(at)).toBe(true);
  });

  it("is told from one that holds every page", () => {
    expect([mapOf("a"), PageMap.of(mapOf("a"), editsOf([["b", "B"]]))].map((m) => PageMap.isPartial(m))).toEqual([false, false]);
  });
});

describe("negative: a partial map", () => {
  it("throws for a page nobody looked for, rather than say there is none", () => {
    for (const at of [some(), PageMap.of(some(), editsOf([["n", "N"]]))]) {
      missing(() => at.get("other"));
      missing(() => at.has("other"));
    }
  });

  it("throws for whatever needs every page", () => {
    const at = some();
    for (const read of [() => at.size, () => [...at], () => [...at.keys()], () => [...at.values()], () => at.entries(), () => at.forEach(() => {}), () => new Map(at)]) missing(read);
  });
});

describe("edge cases: a partial map", () => {
  it("still knows what it doesn't know after more changes than are kept apart, and after a page made and deleted", () => {
    let at: ReadonlyMap<string, Page> = some();
    for (let i = 0; i < 300; i++) at = PageMap.of(at, editsOf([[`n${i}`, `${i}`], ...(i === 0 ? [] : ([[`n${i - 1}`, null]] as Array<[string, null]>))]));
    expect([at.get("n299")?.title, at.get("a")?.title, at.get("none")]).toEqual(["299", "a", undefined]);
    // Those deleted along the way were known when they were deleted; one never seen isn't.
    expect(Array.from({ length: 299 }, (_, i) => at.get(`n${i}`)).filter((p) => p !== undefined)).toEqual([]);
    missing(() => at.get("n300"));
    missing(() => at.size);
  });

  it("knows a page made and deleted within a few changes is gone", () => {
    const at = PageMap.of(PageMap.of(some(), editsOf([["n", "N"]])), editsOf([["n", null]]));
    expect(at.get("n")).toBeUndefined();
  });

  it("answers for nothing when nothing was looked for", () => {
    missing(() => PageMap.partial([], []).get("a"));
    missing(() => PageMap.partial([], []).size);
  });
});

/** A page under another. */
const child = (id: string, parentId: string | null): Page => ({ ...page(id, id), parentId });
/** "a" with "b" and "c" under it, all read; "p" above "a" and "q" beside it read by themselves; "none" looked for and absent (decision 0190). */
const family = () => PageMap.partial([child("p", null), child("a", "p"), child("b", "a"), child("c", "a"), child("q", null)], ["p", "a", "b", "c", "q", "none"], ["a", "b", "c"]);
const under = (pages: ReadonlyMap<string, Page>, id: string) => [...PageMap.childrenIn(pages)!(id)].sort();

describe("positive: the pages under one, in a partial map", () => {
  it("answers where all of them were read, and for a page that doesn't exist", () => {
    expect(["a", "b", "c", "none"].map((id) => under(family(), id))).toEqual([["b", "c"], [], [], []]);
  });

  it("follows pages moved, made and deleted since", () => {
    const at = PageMap.of(family(), new Map<string, Page | null>([["q", child("q", "b")], ["c", null], ["none", child("none", "a")]]));
    expect(["a", "b", "none"].map((id) => under(at, id))).toEqual([["b", "none"], ["q"], []]);
  });

  it("says nothing of a map that holds every page, which has its own index", () => {
    expect([PageMap.childrenIn(mapOf("a")), PageMap.childrenIn(PageMap.of(mapOf("a"), editsOf([["b", "B"]])))]).toEqual([null, null]);
  });
});

describe("negative: the pages under one, in a partial map", () => {
  it("throws where not all of them were read, even when some are known", () => {
    for (const id of ["p", "q", "never"]) missing(() => under(family(), id));
    // "b" is under "q" now, beside whatever else is: still not known.
    missing(() => under(PageMap.of(family(), new Map([["b", child("b", "q")]])), "q"));
  });

  it("throws for a page moved in whose own were not read", () => {
    const at = PageMap.of(family(), new Map([["q", child("q", "a")]]));
    expect(under(at, "a")).toEqual(["b", "c", "q"]);
    missing(() => under(at, "q"));
  });
});

describe("edge cases: the pages under one, in a partial map", () => {
  it("keeps what it knows, and doesn't, through more changes than are kept apart", () => {
    let at: ReadonlyMap<string, Page> = family();
    for (let i = 0; i < 300; i++) at = PageMap.of(at, new Map([["b", { ...child("b", "a"), title: `${i}` }], ["none", i % 2 === 0 ? child("none", "b") : null]]));
    expect(["a", "b", "none"].map((id) => under(at, id))).toEqual([["b", "c"], [], []]);
    missing(() => under(at, "p"));
  });

  it("never takes a page changed for one whose own were read, however many changes later", () => {
    let at: ReadonlyMap<string, Page> = family();
    for (let i = 0; i < 300; i++) {
      at = PageMap.of(at, new Map([["q", { ...child("q", "a"), title: `${i}` }], [`n${i}`, child(`n${i}`, null)]]));
      missing(() => under(at, "q"));
    }
    expect(under(at, "a")).toEqual(["b", "c", "q"]);
  });

  it("knows a page deleted, and made again, has none left from before", () => {
    const gone = PageMap.of(family(), new Map([["a", null], ["b", null], ["c", null]]));
    expect(under(gone, "a")).toEqual([]);
    expect(under(PageMap.of(gone, new Map([["a", child("a", null)]])), "a")).toEqual([]);
  });

  it("answers for none when none were read with theirs", () => {
    missing(() => under(some(), "a"));
    expect(under(some(), "none")).toEqual([]);
  });
});

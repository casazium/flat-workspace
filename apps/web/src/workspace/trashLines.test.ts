import { describe, expect, it } from "vitest";
import type { TrashedPage } from "../rows/queries.ts";
import { insideWords, trashLines } from "./trashLines.ts";

const gone = (id: string, parentId: string | null = null): TrashedPage => ({ id, parentId, title: id, icon: null, sortKey: "a0", trashedAt: "2026-12-01T10:00:00.000Z", private: false, inside: { pages: 0, tables: 0, rows: 0 } });
const live = (id: string, parentId: string | null = null, title = id.toUpperCase()) => ({ id, parentId, title });
const short = (trash: TrashedPage[], pages: ReturnType<typeof live>[] = [], restoring: string[] = []) => trashLines(trash, pages, new Set(restoring)).map((l) => [l.page.id, l.where]);

describe("positive", () => {
  it("lists pages in the order given, each with the page it was in", () => {
    expect(short([gone("b", "home"), gone("a")], [live("home")])).toEqual([["b", "HOME"], ["a", null]]);
  });
});

describe("negative", () => {
  it("leaves out a page deleted for good whose row is still on the device, and nothing else", () => {
    expect(trashLines([gone("a"), gone("b")], [], new Set(), new Map(), new Set(["a", "other"])).map((l) => l.page.id)).toEqual(["b"]);
  });

  it("has no words for what isn't there", () => {
    expect(insideWords({ pages: 0, tables: 0, rows: 0 })).toBeNull();
  });

  it("leaves out what a restore waiting for the server will bring back, at any depth", () => {
    expect(short([gone("in", "top"), gone("deep", "mid"), gone("other", "home")], [live("top"), live("mid", "top"), live("home")], ["top"])).toEqual([["other", "HOME"]]);
  });

  it("names no page for one whose parent isn't on the device, as a guest's may not be", () => {
    expect(short([gone("a", "elsewhere")])).toEqual([["a", null]]);
  });
});

describe("edge cases", () => {
  it.each([
    [1, 0, 0, "1 page"],
    [0, 1, 0, "1 database"],
    [0, 0, 1, "1 row"],
    [2, 0, 1, "2 pages and 1 row"],
    [14, 2, 1230, "14 pages, 2 databases and 1,230 rows"],
  ])("says %i pages, %i databases and %i rows as “%s”", (pages, tables, rows, words) => {
    expect(insideWords({ pages, tables, rows })).toBe(words);
  });

  it("leaves out what went with a page put back here until it's back too, and lists what had gone before it", () => {
    const at = "2026-12-01T10:00:00.000Z";
    const before = { ...gone("before", "top"), trashedAt: "2026-11-01T10:00:00.000Z" };
    const lines = (restored: Map<string, Set<string>>) => trashLines([gone("in", "top"), before], [live("top")], new Set(), restored).map((l) => l.page.id);
    expect(lines(new Map([["top", new Set([at])]]))).toEqual(["before"]);
    expect(lines(new Map([["other", new Set([at])]]))).toEqual(["in", "before"]);
    expect(lines(new Map())).toEqual(["in", "before"]);
    // Put back, trashed and put back again: what's inside may still have the first time.
    expect(lines(new Map([["top", new Set([at, "2026-12-02T10:00:00.000Z"])]]))).toEqual(["before"]);
  });

  it("has no lines for an empty trash", () => {
    expect(short([], [live("home")], ["home"])).toEqual([]);
  });

  it("keeps a page restored and then trashed again, whose own restore is still waiting", () => {
    expect(short([gone("a")], [], ["a"])).toEqual([["a", null]]);
  });

  it("calls a parent without a title Untitled", () => {
    expect(short([gone("a", "home")], [live("home", null, "  ")])).toEqual([["a", "Untitled"]]);
  });

  it("ends on a loop of parents in bad data", () => {
    expect(short([gone("a", "b")], [live("b", "c"), live("c", "b")], ["x"])).toEqual([["a", "B"]]);
  });
});

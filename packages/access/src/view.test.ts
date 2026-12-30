import { describe, expect, it } from "vitest";
import { applyChange, type Change } from "./changes.ts";
import { fixture } from "./fixture.ts";
import { NotRead, PageMap } from "./pagemap.ts";
import { viewAfter, viewOf, type AccessView, type World } from "./view.ts";

/**
 * The view after a change (M2 PR 11d): `viewAfter` keeps the indexes for a change to a page's title, icon or
 * sort key and builds them again for any other, so it must read exactly as a fresh `viewOf` of the new world.
 */
const world = fixture();
const PAGE_IDS = ["a", "b", "c", "d", "mine", "mine2", "theirs", "z", "n", "missing"];
const USERS = ["owner", "admin", "member", "g1", "g2", "gone", "nobody"];
/** Everything a view says about the fixture's pages, people and links. */
function read(view: AccessView) {
  return {
    pages: PAGE_IDS.map((id) => view.page(id) ?? null),
    children: PAGE_IDS.map((id) => [...view.children(id)]),
    shares: PAGE_IDS.map((id) => [...view.sharesOn(id)]),
    links: PAGE_IDS.map((id) => [...view.linksOn(id)]),
    sharedWith: USERS.flatMap((u) => ["w1", "w2"].map((w) => [...view.sharedWith(u, w)])),
    members: ["w1", "w2"].map((w) => [...view.members(w)]),
    counts: USERS.map((u) => view.workspaceCount(u)),
    enabled: ["w1", "w2"].map((w) => view.linksEnabled(w)),
    link: ["L1", "L2", "L3"].map((id) => view.link(id) ?? null),
  };
}
const after = (change: Change, from: World = world) => {
  const next = applyChange(from, "owner", change, "2026-12-08T00:00:00Z");
  return { kept: viewAfter(viewOf(from), next, change), fresh: viewOf(next) };
};

describe("positive", () => {
  it("reads a renamed, re-iconed or re-ordered page from the new world with the old indexes, as a fresh view would", () => {
    for (const change of [
      { kind: "updatePage", id: "b", title: "Renamed" },
      { kind: "updatePage", id: "c", icon: "🧪" },
      { kind: "updatePage", id: "a", sortKey: "zz" },
    ] satisfies Change[]) {
      const { kept, fresh } = after(change);
      expect(read(kept)).toEqual(read(fresh));
    }
    expect(after({ kind: "updatePage", id: "b", title: "Renamed" }).kept.page("b")?.title).toBe("Renamed");
  });
});

describe("negative", () => {
  it("builds the indexes again for every change that can move them", () => {
    for (const change of [
      { kind: "createPage", page: { id: "n", workspaceId: "w1", parentId: "a", scope: "workspace", title: "n", sortKey: "n" } },
      { kind: "movePage", id: "c", parentId: "d" },
      { kind: "trashPage", id: "a" },
      { kind: "deletePage", id: "b" },
      { kind: "setShare", pageId: "d", userId: "g2", level: "edit" },
      { kind: "setRole", workspaceId: "w1", userId: "member", role: null },
      { kind: "createLink", id: "L3", pageId: "d" },
      { kind: "setLinks", workspaceId: "w1", enabled: false },
    ] satisfies Change[]) {
      const { kept, fresh } = after(change);
      expect(read(kept), change.kind).toEqual(read(fresh));
    }
  });

  it("would read stale children if it kept the indexes for a move: the reason it doesn't", () => {
    const change: Change = { kind: "movePage", id: "c", parentId: "d" };
    const next = applyChange(world, "owner", change, "t");
    const stale = { ...viewOf(world), page: (id: string) => next.pages.get(id) };
    expect(stale.children("d")).toEqual([]);
    expect(viewAfter(viewOf(world), next, change).children("d")).toEqual(["c"]);
  });
});

describe("edge cases", () => {
  it("stays right through a chain of renames and a move between them", () => {
    let from = world;
    let view = viewOf(world);
    for (const change of [
      { kind: "updatePage", id: "a", title: "One" },
      { kind: "updatePage", id: "b", title: "Two" },
      { kind: "movePage", id: "b", parentId: "d" },
      { kind: "updatePage", id: "b", title: "Three ✨" },
    ] satisfies Change[]) {
      const next = applyChange(from, "owner", change, "t", view);
      view = viewAfter(view, next, change);
      from = next;
      expect(read(view)).toEqual(read(viewOf(next)));
    }
    expect(view.page("b")).toMatchObject({ title: "Three ✨", parentId: "d" });
  });
});

/** The fixture's world with only these pages looked for (decision 0187). */
const only = (...ids: string[]): World => ({ ...world, pages: PageMap.partial(ids.flatMap((id) => world.pages.get(id) ?? []), ids) });

describe("positive: with some of the pages", () => {
  it("answers as with all of them for the pages looked for, and for people, shares and links", () => {
    const [part, whole] = [viewOf(only("a", "b", "missing")), viewOf(world)];
    for (const id of ["a", "b", "missing"]) expect(part.page(id)).toEqual(whole.page(id));
    for (const id of PAGE_IDS) expect([part.sharesOn(id), part.linksOn(id)]).toEqual([whole.sharesOn(id), whole.linksOn(id)]);
    for (const w of ["w1", "w2"]) expect([part.members(w), part.linksEnabled(w)]).toEqual([whole.members(w), whole.linksEnabled(w)]);
    for (const u of USERS) expect(part.workspaceCount(u)).toBe(whole.workspaceCount(u));
    expect(world.shares.length).toBeGreaterThan(0);
  });
});

describe("negative: with some of the pages", () => {
  it("throws for a page not looked for, for the pages under one, and for those shared with someone", () => {
    const part = viewOf(only("a", "b"));
    for (const ask of [() => part.page("c"), () => part.children("a"), () => part.sharedWith("g1", "w1")]) expect(ask).toThrow(NotRead);
  });
});

describe("edge cases: with some of the pages", () => {
  it("still throws after a change that keeps the indexes and one that builds them again", () => {
    for (const change of [{ kind: "updatePage", id: "b", title: "Two" }, { kind: "movePage", id: "b", parentId: null }] satisfies Change[]) {
      const [from, view] = [only("a", "b"), viewOf(only("a", "b"))];
      const next = viewAfter(view, applyChange(from, "owner", change, "t", view), change);
      expect(next.page("b")).toBeDefined();
      for (const ask of [() => next.page("c"), () => next.children("a"), () => next.sharedWith("g1", "w1")]) expect(ask).toThrow(NotRead);
    }
  });
});

describe("edge cases: with some of the pages, and all that is under one", () => {
  it("gives what is under it as with all of them, before and after a move, and throws for one it wasn't told of", () => {
    const ids = [...PAGE_IDS];
    const part: World = { ...world, pages: PageMap.partial(ids.flatMap((id) => world.pages.get(id) ?? []), ids, ["a", "b", "c"]) };
    const sorted = (view: ReturnType<typeof viewOf>) => ["a", "b", "c"].map((id) => [...view.children(id)].sort());
    expect(sorted(viewOf(part))).toEqual(sorted(viewOf(world)));
    expect(viewOf(world).children("a").length).toBeGreaterThan(0);
    const change: Change = { kind: "movePage", id: "c", parentId: "a" };
    const [next, whole] = [part, world].map((w) => viewAfter(viewOf(w), applyChange(w, "owner", change, "t"), change));
    expect(sorted(next!)).toEqual(sorted(whole!));
    for (const ask of [() => next!.children("d"), () => next!.sharedWith("g1", "w1")]) expect(ask).toThrow(NotRead);
  });
});

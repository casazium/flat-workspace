import { describe, expect, it } from "vitest";
import { applyChange, type Change } from "./changes.ts";
import { fixture } from "./fixture.ts";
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

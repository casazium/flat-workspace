import { describe, expect, it } from "vitest";
import { fixture, page, priv } from "./fixture.ts";
import { ancestry, bodyAccess, guestLevel, isWithin, pageAccess, subtree } from "./pages.ts";
import { guestRowId, scopeId } from "./types.ts";
import { makeWorld, roleOf, viewOf } from "./view.ts";

const view = viewOf(fixture());

describe("positive", () => {
  it("lets owners, admins and members edit every workspace page", () => {
    for (const user of ["owner", "admin", "member"]) for (const id of ["a", "b", "c", "d"]) expect(pageAccess(view, user, id)).toBe("edit");
  });

  it("gives guests the highest level shared on the page or above, and nothing elsewhere", () => {
    expect(["a", "b", "c", "d"].map((id) => pageAccess(view, "g1", id))).toEqual(["none", "view", "edit", "none"]);
    expect(["a", "b", "c", "d"].map((id) => pageAccess(view, "g2", id))).toEqual(["view", "view", "view", "none"]);
  });

  it("keeps a Private page for its owner alone, whatever anyone else's role", () => {
    expect(pageAccess(view, "member", "mine2")).toBe("edit");
    for (const user of ["owner", "admin", "g1"]) expect(pageAccess(view, user, "mine2")).toBe("none");
    expect(pageAccess(view, "admin", "theirs")).toBe("edit");
    expect(pageAccess(view, "owner", "theirs")).toBe("none");
  });

  it("walks the tree: ancestry nearest first, subtrees parents first", () => {
    expect(ancestry(view, "c").map((p) => p.id)).toEqual(["c", "b", "a"]);
    expect(subtree(view, "a")).toEqual(["a", "b", "c"]);
    expect(isWithin(view, "c", "a")).toBe(true);
    expect(isWithin(view, "a", "c")).toBe(false);
  });

  it("names guest rows and scopes as the sync streams key them", () => {
    expect(guestRowId({ userId: "g1", pageId: "c" })).toBe("g1:c");
    expect(scopeId(view.page("a")!)).toBe("w1");
    expect(scopeId(view.page("mine")!)).toBe("member");
  });

  it("indexes a world: roles, shares by user, membership counts, links", () => {
    expect(roleOf(view, "w2", "g1")).toBe("member");
    expect(view.sharedWith("g1", "w1")).toEqual(["b", "c"]);
    expect(view.sharedWith("g1", "w2")).toEqual(["z"]);
    expect(view.workspaceCount("owner")).toBe(2);
    expect(view.link("L1")?.pageId).toBe("b");
    expect(view.linksEnabled("w1")).toBe(true);
  });
});

describe("negative", () => {
  it("gives removed members, strangers and other workspaces' members nothing", () => {
    for (const user of ["gone", "stranger"]) expect(pageAccess(view, user, "a")).toBe("none");
    expect(pageAccess(view, "admin", "z")).toBe("none");
  });

  it("doesn't let a share give a guest a Private page", () => {
    const world = makeWorld({ pages: [priv("p", null, "m")], shares: [{ pageId: "p", userId: "g", level: "edit" }], members: [...fixture().members, { workspaceId: "w1", userId: "g", role: "guest", removed: false }] });
    const v = viewOf(world);
    expect(pageAccess(v, "g", "p")).toBe("none");
    expect(guestLevel(v, "g", v.page("p")!)).toBe("none");
  });

  it("knows nothing of pages that don't exist", () => {
    expect(pageAccess(view, "owner", "nope")).toBe("none");
    expect(bodyAccess(view, "owner", "nope")).toBe("none");
    expect(ancestry(view, "nope")).toEqual([]);
    expect(subtree(view, "nope")).toEqual([]);
    expect(isWithin(view, "nope", "a")).toBe(false);
    expect(view.sharesOn("nope")).toEqual([]);
    expect(view.members("w9")).toEqual([]);
    expect(view.workspaceCount("stranger")).toBe(0);
  });

  it("closes a trashed page's body to everyone while its row stays readable", () => {
    const v = viewOf(makeWorld({ pages: [page("t", null, { trashedAt: "2026-12-06" })], members: fixture().members }));
    expect(pageAccess(v, "member", "t")).toBe("edit");
    expect(bodyAccess(v, "member", "t")).toBe("none");
    expect(bodyAccess(view, "g1", "c")).toBe("edit");
  });
});

describe("edge cases", () => {
  it("stops at a cycle or a missing parent instead of looping", () => {
    const v = viewOf(makeWorld({ pages: [page("x", "y"), page("y", "x"), page("orphan", "missing")] }));
    expect(ancestry(v, "x").map((p) => p.id)).toEqual(["x", "y"]);
    expect(subtree(v, "x")).toEqual(["x", "y"]);
    expect(ancestry(v, "orphan").map((p) => p.id)).toEqual(["orphan"]);
  });

  it("lets edit beat view whichever is nearer", () => {
    const shares = (near: "view" | "edit", far: "view" | "edit") => [
      { pageId: "c", userId: "g2", level: near },
      { pageId: "a", userId: "g2", level: far },
    ];
    const at = (near: "view" | "edit", far: "view" | "edit") => pageAccess(viewOf(makeWorld({ pages: [...fixture().pages.values()], shares: shares(near, far), members: fixture().members })), "g2", "c");
    expect([at("view", "edit"), at("edit", "view"), at("view", "view"), at("edit", "edit")]).toEqual(["edit", "edit", "view", "edit"]);
  });

  it("treats a Private page left without an owner id as the workspace's scope", () => {
    expect(scopeId(page("odd", null, { scope: "private", ownerId: null }))).toBe("w1");
  });

  it("works on an empty world", () => {
    const v = viewOf(makeWorld());
    expect(v.page("a")).toBeUndefined();
    expect(v.children("a")).toEqual([]);
    expect(v.sharedWith("g1", "w1")).toEqual([]);
    expect(v.link("L1")).toBeUndefined();
  });

  it("ignores a share on a page the world doesn't hold", () => {
    const v = viewOf(makeWorld({ shares: [{ pageId: "ghost", userId: "g1", level: "view" }] }));
    expect(v.sharesOn("ghost")).toHaveLength(1);
    expect(v.sharedWith("g1", "w1")).toEqual([]);
  });
});

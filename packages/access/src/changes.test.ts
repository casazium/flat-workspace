import { describe, expect, it } from "vitest";
import { affectedPages, applyChange, authorize, type Change } from "./changes.ts";
import { fixture, member, MEMBERS, page, PAGES, SHARES } from "./fixture.ts";
import { MAX_WORKSPACES_PER_USER } from "./roles.ts";
import type { Role } from "./types.ts";
import { makeWorld, viewOf, type World } from "./view.ts";

const world = fixture();
const view = viewOf(world);
const can = (actor: string, change: Change, v = view) => authorize(v, actor, change);
const code = (actor: string, change: Change, v = view) => {
  const verdict = authorize(v, actor, change);
  return verdict.ok ? "ok" : verdict.code;
};
const create = (id: string, parentId: string | null, scope: "workspace" | "private" = "workspace", workspaceId = "w1"): Change => ({
  kind: "createPage",
  page: { id, workspaceId, parentId, scope, title: id, sortKey: id },
});
const apply = (actor: string, change: Change, w: World = world): World => {
  expect(authorize(viewOf(w), actor, change)).toEqual({ ok: true });
  return applyChange(w, actor, change, "2026-12-06T12:00:00Z");
};
const trashed = (w: World) => [...w.pages.values()].filter((p) => p.trashedAt !== null).map((p) => p.id);

describe("positive", () => {
  it("lets members create pages anywhere in the workspace and in their own Private section", () => {
    expect(can("member", create("n", null))).toEqual({ ok: true });
    expect(can("member", create("n", "c"))).toEqual({ ok: true });
    expect(can("member", create("n", "mine2", "private"))).toEqual({ ok: true });
    expect(can("member", create("n", null, "private"))).toEqual({ ok: true });
  });

  it("lets a guest create under a page they can edit", () => {
    expect(can("g1", create("n", "c"))).toEqual({ ok: true });
  });

  it("creates a Private page owned by its creator, and a workspace page owned by nobody", () => {
    const w = apply("member", create("n", "mine", "private"));
    expect(w.pages.get("n")).toMatchObject({ scope: "private", ownerId: "member", parentId: "mine", icon: null, trashedAt: null });
    expect(apply("owner", create("m", null)).pages.get("m")).toMatchObject({ scope: "workspace", ownerId: null });
  });

  it("renames, re-icons and re-sorts pages for anyone who can edit them", () => {
    const w = apply("g1", { kind: "updatePage", id: "c", title: "New", icon: "🙂", sortKey: "k" });
    expect(w.pages.get("c")).toMatchObject({ title: "New", icon: "🙂", sortKey: "k", parentId: "b" });
    expect(apply("g1", { kind: "updatePage", id: "c", icon: null }).pages.get("c")!.title).toBe("Title c");
  });

  it("trashes a subtree with one stamp and restores it", () => {
    const w = apply("member", { kind: "trashPage", id: "a" });
    expect(trashed(w)).toEqual(["a", "b", "c"]);
    expect(new Set(["a", "b", "c"].map((id) => w.pages.get(id)!.trashedAt))).toEqual(new Set(["2026-12-06T12:00:00Z"]));
    expect(trashed(apply("member", { kind: "restorePage", id: "a" }, w))).toEqual([]);
  });

  it("restores only what was trashed with the page, not a subpage trashed earlier", () => {
    const first = applyChange(world, "member", { kind: "trashPage", id: "c" }, "t1");
    const both = applyChange(first, "member", { kind: "trashPage", id: "a" }, "t2");
    expect(trashed(apply("member", { kind: "restorePage", id: "a" }, both))).toEqual(["c"]);
  });

  it("moves pages within the workspace and into and out of the mover's Private section", () => {
    expect(apply("member", { kind: "movePage", id: "c", parentId: "d" }).pages.get("c")!.parentId).toBe("d");
    const made = apply("owner", create("y", "x"), apply("owner", create("x", null)));
    const hidden = apply("owner", { kind: "movePage", id: "x", parentId: null, scope: "private" }, made);
    expect(["x", "y"].map((id) => hidden.pages.get(id))).toMatchObject([
      { scope: "private", ownerId: "owner", createdBy: "owner", parentId: null },
      { scope: "private", ownerId: "owner", createdBy: "owner", parentId: "x" },
    ]);
    const back = apply("owner", { kind: "movePage", id: "x", parentId: "d", scope: "workspace" }, hidden);
    expect(["x", "y"].map((id) => back.pages.get(id))).toMatchObject([
      { scope: "workspace", ownerId: null, parentId: "d" },
      { scope: "workspace", ownerId: null },
    ]);
  });

  it("moves a member's own subtree into Private once they have removed its shares and links themselves", () => {
    let w = world;
    for (const c of [
      { kind: "setShare", pageId: "a", userId: "g2", level: null },
      { kind: "setShare", pageId: "b", userId: "g1", level: null },
      { kind: "setShare", pageId: "c", userId: "g1", level: null },
      { kind: "revokeLink", id: "L1" },
    ] satisfies Change[]) {
      expect(code("member", { kind: "movePage", id: "a", parentId: null, scope: "private" }, viewOf(w))).toBe("invalid");
      w = apply("member", c, w);
    }
    const hidden = apply("member", { kind: "movePage", id: "a", parentId: "mine", scope: "private" }, w);
    expect(["a", "b", "c"].map((id) => hidden.pages.get(id)!.ownerId)).toEqual(["member", "member", "member"]);
    expect(hidden.shares).toEqual(w.shares);
    // Its revoked link goes, so the workspace's list never names a Private page; links elsewhere stay.
    expect(w.links.get("L1")?.revoked).toBe(true);
    expect([...hidden.links.keys()]).toEqual([...w.links.keys()].filter((id) => id !== "L1"));
    expect(hidden.links.size).toBeGreaterThan(0);
  });

  it("lets owners and admins delete trashed workspace pages, and owners their trashed Private pages", () => {
    const t = apply("member", { kind: "trashPage", id: "a" });
    const gone = apply("admin", { kind: "deletePage", id: "a" }, t);
    expect([...gone.pages.keys()]).toEqual(["d", "mine", "mine2", "theirs", "z"]);
    expect(gone.shares.map((s) => s.pageId)).toEqual(["d", "z"]);
    expect(gone.links.has("L1")).toBe(false);
    const p = apply("member", { kind: "trashPage", id: "mine" });
    expect(apply("member", create("n", null)).pages.get("n")!.createdBy).toBe("member");
    expect(apply("member", { kind: "deletePage", id: "mine" }, p).pages.has("mine2")).toBe(false);
  });

  it("shares, changes a share's level, and unshares", () => {
    const shared = apply("member", { kind: "setShare", pageId: "d", userId: "g1", level: "view" });
    expect(shared.shares).toContainEqual({ pageId: "d", userId: "g1", level: "view" });
    const raised = apply("member", { kind: "setShare", pageId: "d", userId: "g1", level: "edit" }, shared);
    expect(raised.shares.filter((s) => s.pageId === "d" && s.userId === "g1")).toEqual([{ pageId: "d", userId: "g1", level: "edit" }]);
    expect(apply("member", { kind: "setShare", pageId: "d", userId: "g1", level: null }, raised).shares).toEqual(SHARES);
  });

  it("removes a member but keeps their row and shares, and re-adds them", () => {
    const removed = apply("admin", { kind: "setRole", workspaceId: "w1", userId: "g1", role: null });
    expect(removed.members).toContainEqual(member("g1", "guest", "w1", true));
    expect(removed.shares).toEqual(SHARES);
    const back = apply("admin", { kind: "setRole", workspaceId: "w1", userId: "g1", role: "member" }, removed);
    expect(back.members.filter((m) => m.userId === "g1" && m.workspaceId === "w1")).toEqual([member("g1", "member")]);
    expect(apply("owner", { kind: "setRole", workspaceId: "w1", userId: "new", role: "guest" }).members).toContainEqual(member("new", "guest"));
  });

  it("revokes a removed member's links, except those an admin keeps, which become the admin's", () => {
    const two = apply("member", { kind: "createLink", id: "L3", pageId: "c" });
    const removed = apply("admin", { kind: "setRole", workspaceId: "w1", userId: "member", role: null, keepLinks: ["L3"] }, two);
    expect(removed.links.get("L1")).toMatchObject({ createdBy: "member", revoked: true });
    expect(removed.links.get("L3")).toMatchObject({ createdBy: "admin", revoked: false });
    expect(removed.links.get("L2")).toEqual(world.links.get("L2"));
    const left = apply("member", { kind: "setRole", workspaceId: "w1", userId: "member", role: null }, two);
    expect(["L1", "L3"].map((id) => left.links.get(id)!.revoked)).toEqual([true, true]);
  });

  it("makes, revokes and switches links", () => {
    const made = apply("member", { kind: "createLink", id: "L3", pageId: "c" });
    expect(made.links.get("L3")).toEqual({ id: "L3", pageId: "c", workspaceId: "w1", createdBy: "member", revoked: false });
    expect(apply("member", { kind: "revokeLink", id: "L3" }, made).links.get("L3")!.revoked).toBe(true);
    expect(can("admin", { kind: "revokeLink", id: "L1" })).toEqual({ ok: true });
    const off = apply("admin", { kind: "setLinks", workspaceId: "w1", enabled: false });
    expect(off.linksOff).toEqual(new Set(["w1"]));
    expect(apply("owner", { kind: "setLinks", workspaceId: "w1", enabled: true }, off).linksOff).toEqual(new Set());
  });

  it("lets owners and admins rename the workspace, and touches nobody's access", () => {
    const once = apply("admin", { kind: "renameWorkspace", workspaceId: "w1", name: "New" });
    expect(once).toEqual({ ...world, renamed: new Map([["w1", "New"]]) });
    expect(apply("owner", { kind: "renameWorkspace", workspaceId: "w1", name: "Newer" }, once).renamed).toEqual(new Map([["w1", "Newer"]]));
    expect(world.renamed.size).toBe(0);
    expect(affectedPages(view, { kind: "renameWorkspace", workspaceId: "w1", name: "New" })).toEqual([]);
  });

  it("names the pages whose guest rows a change can touch", () => {
    expect(affectedPages(view, create("n", "c"))).toEqual(["n"]);
    expect(affectedPages(view, { kind: "updatePage", id: "b", title: "x" })).toEqual(["b"]);
    for (const kind of ["trashPage", "restorePage", "deletePage"] as const) expect(affectedPages(view, { kind, id: "a" })).toEqual(["a", "b", "c"]);
    expect(affectedPages(view, { kind: "movePage", id: "b", parentId: "d" })).toEqual(["b", "c"]);
    expect(affectedPages(view, { kind: "setShare", pageId: "b", userId: "g2", level: "edit" })).toEqual(["b", "c"]);
    expect(affectedPages(view, { kind: "setRole", workspaceId: "w1", userId: "g1", role: "member" })).toEqual(["b", "c"]);
    expect(affectedPages(view, { kind: "createLink", id: "L9", pageId: "b" })).toEqual([]);
    expect(affectedPages(view, { kind: "revokeLink", id: "L1" })).toEqual([]);
    expect(affectedPages(view, { kind: "setLinks", workspaceId: "w1", enabled: false })).toEqual([]);
  });
});

describe("negative", () => {
  it("refuses guests: top-level pages, a Private section, sharing, links, deleting, and pages they only view", () => {
    expect(can("g1", create("n", null))).toMatchObject({ ok: false, code: "forbidden", reason: "guests can't make top-level pages" });
    expect(code("g1", create("n", null, "private"))).toBe("forbidden");
    expect(code("g1", create("n", "b"))).toBe("forbidden");
    expect(code("g1", { kind: "setShare", pageId: "c", userId: "g2", level: "view" })).toBe("forbidden");
    expect(code("g1", { kind: "createLink", id: "L9", pageId: "c" })).toBe("forbidden");
    expect(code("g1", { kind: "revokeLink", id: "L1" })).toBe("forbidden");
    expect(code("g1", { kind: "movePage", id: "c", parentId: null })).toBe("forbidden");
    expect(code("g1", { kind: "movePage", id: "c", parentId: null, scope: "private" })).toBe("forbidden");
    expect(code("g1", { kind: "updatePage", id: "b", title: "x" })).toBe("forbidden");
    expect(code("g1", { kind: "setRole", workspaceId: "w1", userId: "g2", role: null })).toBe("forbidden");
    expect(code("g1", { kind: "setLinks", workspaceId: "w1", enabled: false })).toBe("forbidden");
    expect(code("g1", { kind: "renameWorkspace", workspaceId: "w1", name: "x" })).toBe("forbidden");
  });

  it("treats what a guest can't see as not found, so a refusal never confirms it exists", () => {
    expect(code("g1", { kind: "updatePage", id: "a", title: "x" })).toBe("not_found");
    expect(code("g1", { kind: "updatePage", id: "nope", title: "x" })).toBe("not_found");
    expect(code("g1", create("n", "d"))).toBe("not_found");
    expect(code("g1", { kind: "trashPage", id: "d" })).toBe("not_found");
    expect(code("g1", { kind: "deletePage", id: "d" })).toBe("not_found");
    expect(code("g2", { kind: "revokeLink", id: "L9" })).toBe("not_found");
    const linkOnD = apply("member", { kind: "createLink", id: "L9", pageId: "d" });
    expect(code("g1", { kind: "revokeLink", id: "L9" }, viewOf(linkOnD))).toBe("not_found");
  });

  it("keeps everyone out of other people's Private sections, owners and admins included", () => {
    for (const actor of ["owner", "admin"]) {
      expect(code(actor, { kind: "updatePage", id: "mine", title: "x" })).toBe("not_found");
      expect(code(actor, create("n", "mine", "private"))).toBe("not_found");
      const own = apply(actor, create(`own-${actor}`, null));
      expect(code(actor, { kind: "movePage", id: `own-${actor}`, parentId: "mine", scope: "private" }, viewOf(own))).toBe("not_found");
    }
    const t = applyChange(world, "member", { kind: "trashPage", id: "mine" }, "t");
    expect(code("owner", { kind: "deletePage", id: "mine" }, viewOf(t))).toBe("not_found");
  });

  it("refuses removed members and strangers everything", () => {
    for (const actor of ["gone", "stranger"]) {
      expect(code(actor, create("n", null))).toBe("not_found");
      expect(code(actor, { kind: "updatePage", id: "a", title: "x" })).toBe("not_found");
      expect(code(actor, { kind: "setRole", workspaceId: "w1", userId: "g1", role: null })).toBe("not_found");
      expect(code(actor, { kind: "setLinks", workspaceId: "w1", enabled: false })).toBe("not_found");
      expect(code(actor, { kind: "renameWorkspace", workspaceId: "w1", name: "x" })).toBe("not_found");
    }
  });

  it("refuses members deleting from the trash, switching links, changing roles, and pages across workspaces", () => {
    const t = viewOf(applyChange(world, "member", { kind: "trashPage", id: "d" }, "t"));
    expect(code("member", { kind: "deletePage", id: "d" }, t)).toBe("forbidden");
    expect(code("member", { kind: "setLinks", workspaceId: "w1", enabled: false })).toBe("forbidden");
    expect(code("member", { kind: "renameWorkspace", workspaceId: "w1", name: "x" })).toBe("forbidden");
    expect(code("member", { kind: "setRole", workspaceId: "w1", userId: "g1", role: "member" })).toBe("forbidden");
    expect(code("owner", create("n", "z"))).toBe("not_found");
    expect(code("owner", { kind: "movePage", id: "a", parentId: "z" })).toBe("not_found");
  });

  it("refuses cycles, mixed sections, the trash, and repeated ids", () => {
    expect(can("member", { kind: "movePage", id: "a", parentId: "c" })).toMatchObject({ ok: false, code: "cycle" });
    expect(code("member", { kind: "movePage", id: "a", parentId: "a" })).toBe("cycle");
    expect(code("member", create("n", "mine"))).toBe("invalid");
    expect(code("member", { kind: "movePage", id: "c", parentId: "mine" })).toBe("invalid");
    expect(code("member", create("a", null))).toBe("invalid");
    expect(code("member", { kind: "createLink", id: "L1", pageId: "c" })).toBe("invalid");
    const t = viewOf(applyChange(world, "member", { kind: "trashPage", id: "a" }, "t"));
    expect(code("member", create("n", "b"), t)).toBe("invalid");
    expect(code("member", { kind: "updatePage", id: "b", title: "x" }, t)).toBe("invalid");
    expect(code("member", { kind: "trashPage", id: "b" }, t)).toBe("invalid");
    expect(code("member", { kind: "movePage", id: "b", parentId: "d" }, t)).toBe("invalid");
    expect(code("member", { kind: "movePage", id: "d", parentId: "b" }, t)).toBe("invalid");
    expect(code("member", { kind: "restorePage", id: "b" }, t)).toBe("invalid");
    expect(code("member", { kind: "createLink", id: "L9", pageId: "b" }, t)).toBe("invalid");
    expect(code("member", { kind: "restorePage", id: "d" })).toBe("invalid");
    expect(code("admin", { kind: "deletePage", id: "d" })).toBe("invalid");
  });

  it("refuses empty updates, shares of Private pages, shares with outsiders, and links where they're off", () => {
    expect(code("member", { kind: "updatePage", id: "a" })).toBe("invalid");
    expect(code("member", { kind: "setShare", pageId: "mine", userId: "g1", level: "view" })).toBe("invalid");
    expect(code("member", { kind: "createLink", id: "L9", pageId: "mine" })).toBe("invalid");
    expect(can("member", { kind: "setShare", pageId: "a", userId: "stranger", level: "view" })).toMatchObject({ ok: false, code: "invalid" });
    expect(code("member", { kind: "setShare", pageId: "a", userId: "gone", level: "view" })).toBe("invalid");
    expect(code("member", { kind: "createLink", id: "L9", pageId: "a" }, viewOf(fixture({ linksOff: ["w1"] })))).toBe("forbidden");
  });

  it("refuses moving into Private what the mover didn't make, whatever their role", () => {
    const blank = viewOf(makeWorld({ pages: PAGES, members: MEMBERS }));
    for (const actor of ["owner", "admin"]) {
      expect(can(actor, { kind: "movePage", id: "c", parentId: null, scope: "private" }, blank)).toMatchObject({ ok: false, code: "forbidden" });
    }
    const theirChild = apply("owner", create("o-child", "c"));
    const bare = viewOf(makeWorld({ pages: [...theirChild.pages.values()], members: MEMBERS }));
    expect(code("member", { kind: "movePage", id: "a", parentId: null, scope: "private" }, bare)).toBe("forbidden");
    expect(code("member", { kind: "movePage", id: "c", parentId: null, scope: "private" }, bare)).toBe("forbidden");
    const m1 = viewOf(makeWorld({ pages: [page("old", null, { createdBy: null })], members: MEMBERS }));
    expect(code("member", { kind: "movePage", id: "old", parentId: null, scope: "private" }, m1)).toBe("forbidden");
  });

  it("refuses keeping links unless an owner or admin removes or demotes someone else, and only that person's live links", () => {
    const keep = (actor: string, role: Role | null, keepLinks: string[], userId = "member", workspaceId = "w1", v = view) =>
      code(actor, { kind: "setRole", workspaceId, userId, role, keepLinks }, v);
    expect(keep("member", null, ["L1"])).toBe("forbidden");
    const twoMembers = viewOf(makeWorld({ pages: PAGES, members: [...MEMBERS, member("m2", "member")], links: [...world.links.values()] }));
    expect(keep("m2", null, ["L1"], "member", "w1", twoMembers)).toBe("forbidden");
    expect(keep("admin", "admin", ["L1"])).toBe("forbidden");
    const adminLink = viewOf(applyChange(world, "admin", { kind: "createLink", id: "LA", pageId: "d" }, "t"));
    expect(keep("admin", null, ["LA"], "admin", "w1", adminLink)).toBe("forbidden");
    expect(keep("admin", null, ["L2"])).toBe("invalid");
    expect(keep("admin", null, ["nope"])).toBe("invalid");
    expect(keep("owner", null, ["LA"], "member", "w1", adminLink)).toBe("invalid");
    const w2Link = viewOf(makeWorld({ pages: PAGES, members: [...MEMBERS, member("member", "member", "w2")], links: [{ id: "LZ", pageId: "z", workspaceId: "w2", createdBy: "member", revoked: false }] }));
    expect(keep("admin", null, ["LZ"], "member", "w1", w2Link)).toBe("invalid");
  });

  it("refuses joining a workspace past the per-person cap", () => {
    const many = Array.from({ length: MAX_WORKSPACES_PER_USER }, (_, i) => member("busy", "member", `x${i}`));
    const v = viewOf(makeWorld({ pages: PAGES, members: [...MEMBERS, ...many] }));
    expect(can("owner", { kind: "setRole", workspaceId: "w1", userId: "busy", role: "guest" }, v)).toMatchObject({ ok: false, code: "too_large" });
  });
});

describe("edge cases", () => {
  it("lets anyone remove a share, even with someone no longer in the workspace", () => {
    const w = apply("member", { kind: "setShare", pageId: "a", userId: "gone", level: null });
    expect(w.shares).toEqual(SHARES);
  });

  it("accepts a change of role to the same role, and a cap-bound person changing role where they already are", () => {
    expect(can("admin", { kind: "setRole", workspaceId: "w1", userId: "g1", role: "guest" })).toEqual({ ok: true });
    const many = Array.from({ length: MAX_WORKSPACES_PER_USER }, (_, i) => member("g1", "member", `x${i}`));
    const v = viewOf(makeWorld({ pages: PAGES, members: [...MEMBERS, ...many] }));
    expect(can("admin", { kind: "setRole", workspaceId: "w1", userId: "g1", role: "member" }, v)).toEqual({ ok: true });
  });

  it("allows the person one short of the workspace cap to join one more", () => {
    const many = Array.from({ length: MAX_WORKSPACES_PER_USER - 1 }, (_, i) => member("busy", "member", `x${i}`));
    const v = viewOf(makeWorld({ pages: PAGES, members: [...MEMBERS, ...many] }));
    expect(can("owner", { kind: "setRole", workspaceId: "w1", userId: "busy", role: "guest" }, v)).toEqual({ ok: true });
  });

  it("lets a guest trash and restore the very page shared with them, and restore a page whose parent is fine", () => {
    const t = apply("g1", { kind: "trashPage", id: "c" });
    expect(trashed(t)).toEqual(["c"]);
    expect(trashed(apply("g1", { kind: "restorePage", id: "c" }, t))).toEqual([]);
  });

  it("restores a top-level page", () => {
    const t = apply("member", { kind: "trashPage", id: "d" });
    expect(trashed(apply("member", { kind: "restorePage", id: "d" }, t))).toEqual([]);
  });

  it("lets a removed member's re-add bring back the same Private pages and shares", () => {
    const w0 = makeWorld({ pages: [page("p", null, { scope: "private", ownerId: "m" })], members: [member("o", "owner"), member("m", "member")] });
    const removed = apply("o", { kind: "setRole", workspaceId: "w1", userId: "m", role: null }, w0);
    expect(code("m", { kind: "updatePage", id: "p", title: "x" }, viewOf(removed))).toBe("not_found");
    const back = apply("o", { kind: "setRole", workspaceId: "w1", userId: "m", role: "member" }, removed);
    expect(can("m", { kind: "updatePage", id: "p", title: "x" }, viewOf(back))).toEqual({ ok: true });
  });

  it("removes someone who was never a member as a no-op world change", () => {
    const w = applyChange(world, "owner", { kind: "setRole", workspaceId: "w1", userId: "nobody", role: null }, "t");
    expect(w.members).toEqual(world.members);
  });

  it("revokes a link the creator made even after links were switched off", () => {
    expect(can("member", { kind: "revokeLink", id: "L1" }, viewOf(fixture({ linksOff: ["w1"] })))).toEqual({ ok: true });
  });

  it("revokes links on a demotion to guest, but not on a promotion or a move between roles that can make links", () => {
    expect(apply("admin", { kind: "setRole", workspaceId: "w1", userId: "member", role: "guest" }).links.get("L1")!.revoked).toBe(true);
    expect(apply("admin", { kind: "setRole", workspaceId: "w1", userId: "member", role: "admin" }).links.get("L1")!.revoked).toBe(false);
    expect(apply("owner", { kind: "setRole", workspaceId: "w1", userId: "member", role: "owner" }).links).toEqual(world.links);
  });

  it("doesn't bring a removed member's links back when they are re-added", () => {
    const removed = apply("admin", { kind: "setRole", workspaceId: "w1", userId: "member", role: null });
    const back = apply("admin", { kind: "setRole", workspaceId: "w1", userId: "member", role: "member" }, removed);
    expect(back.links.get("L1")!.revoked).toBe(true);
  });

  it("accepts an empty keep list from anyone allowed the change, and ignores an ancestor's share or a revoked link when moving into Private", () => {
    expect(can("member", { kind: "setRole", workspaceId: "w1", userId: "member", role: null, keepLinks: [] })).toEqual({ ok: true });
    let w = apply("member", create("x", "a"));
    w = apply("member", { kind: "createLink", id: "LX", pageId: "x" }, w);
    w = apply("member", { kind: "revokeLink", id: "LX" }, w);
    expect(can("member", { kind: "movePage", id: "x", parentId: null, scope: "private" }, viewOf(w))).toEqual({ ok: true });
  });

  it("names no pages for a share on a page that doesn't exist, or a role change for someone with no shares", () => {
    expect(affectedPages(view, { kind: "setShare", pageId: "nope", userId: "g1", level: "view" })).toEqual([]);
    expect(affectedPages(view, { kind: "setRole", workspaceId: "w1", userId: "member", role: "guest" })).toEqual(["d"]);
    expect(affectedPages(view, { kind: "setRole", workspaceId: "w1", userId: "admin", role: "guest" })).toEqual([]);
  });

  it("names a page once when several of a person's shares overlap", () => {
    expect(affectedPages(view, { kind: "setRole", workspaceId: "w1", userId: "g1", role: null })).toEqual(["b", "c"]);
  });
});

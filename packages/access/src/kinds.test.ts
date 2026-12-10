import { describe, expect, it } from "vitest";
import { applyChange, authorize, type Change } from "./changes.ts";
import { MEMBERS, page, PAGES, priv, SHARES } from "./fixture.ts";
import type { PageKind, Scope } from "./types.ts";
import { makeWorld, viewOf, type World } from "./view.ts";

/**
 * Page kinds (M3 PR 2): a database holds only rows, and a row lives only in a database and never leaves it. A guest
 * with an edit share makes databases and rows like a member (M3 PR 6a), and a row is shared only with its database. `db` is a workspace database with row `r1`; `pdb` is member's Private database.
 */
const world: World = makeWorld({
  pages: [
    ...PAGES,
    page("db", "a", { kind: "database" }),
    page("r1", "db", { kind: "row" }),
    priv("pdb", null, "member"),
    page("pr1", "pdb", { kind: "row", scope: "private", ownerId: "member", createdBy: "member" }),
  ].map((p) => (p.id === "pdb" ? { ...p, kind: "database" as const } : p)),
  shares: [...SHARES, { pageId: "db", userId: "g1", level: "edit" }],
  members: MEMBERS,
  links: [],
  linksOff: [],
});
const view = viewOf(world);
const create = (id: string, parentId: string | null, kind?: PageKind, scope: Scope = "workspace"): Change => ({
  kind: "createPage",
  page: { id, workspaceId: "w1", parentId, scope, title: id, sortKey: id, ...(kind === undefined ? {} : { kind }) },
});
const code = (actor: string, change: Change) => {
  const v = authorize(view, actor, change);
  return v.ok ? "ok" : v.code;
};
const message = (actor: string, change: Change) => {
  const v = authorize(view, actor, change);
  return v.ok ? "ok" : v.reason;
};

describe("positive", () => {
  it("lets a member make a database anywhere a page goes, and rows in it", () => {
    expect(code("member", create("n", null, "database"))).toBe("ok");
    expect(code("member", create("n", "c", "database"))).toBe("ok");
    expect(code("member", create("n", null, "database", "private"))).toBe("ok");
    expect(code("member", create("n", "db", "row"))).toBe("ok");
    expect(code("member", create("n", "pdb", "row", "private"))).toBe("ok");
  });

  it("lets a guest make rows in a database shared with them to edit, and a database under a page they may edit", () => {
    expect(code("g1", create("n", "db", "row"))).toBe("ok");
    expect(code("g1", create("n", "c", "database"))).toBe("ok");
    expect(code("g1", { kind: "updatePage", id: "r1", title: "Renamed" })).toBe("ok");
  });

  it("records the kind on the page it makes, and leaves plain pages without one", () => {
    const made = applyChange(world, "member", create("n", "db", "row"), "2026-12-10T12:00:00Z");
    expect(made.pages.get("n")?.kind).toBe("row");
    const plain = applyChange(world, "member", create("m", "c", "page"), "2026-12-10T12:00:00Z");
    expect(plain.pages.get("m")).not.toHaveProperty("kind");
  });

  it("moves a database with its rows, and lets a row be renamed or reordered", () => {
    expect(code("member", { kind: "movePage", id: "db", parentId: "d" })).toBe("ok");
    expect(code("member", { kind: "updatePage", id: "r1", title: "Renamed", sortKey: "z" })).toBe("ok");
    expect(code("member", { kind: "trashPage", id: "r1" })).toBe("ok");
  });
});

describe("negative", () => {
  it("refuses a row outside a database: at the top, under a page or under another row", () => {
    expect(message("member", create("n", null, "row"))).toBe("a row goes in a database");
    expect(message("member", create("n", "c", "row"))).toBe("a row goes in a database");
    expect(message("member", create("n", "r1", "row"))).toBe("a row goes in a database");
  });

  it("refuses a page or a database directly in a database", () => {
    expect(message("member", create("n", "db"))).toBe("only rows go directly in a database");
    expect(message("member", create("n", "db", "database"))).toBe("only rows go directly in a database");
    expect(message("member", { kind: "movePage", id: "c", parentId: "db" })).toBe("only rows go directly in a database");
  });

  it("refuses moving a row out of its database, to another, or into a Private section", () => {
    expect(message("member", { kind: "movePage", id: "r1", parentId: null })).toBe("a row stays in its database");
    expect(message("member", { kind: "movePage", id: "r1", parentId: "pdb", scope: "private" })).toBe("a row stays in its database");
    expect(message("member", { kind: "movePage", id: "r1", parentId: "db", scope: "private" })).toBe("a row stays in its database");
  });

  it("refuses a guest rows in a database they may only view, and a share on a single row", () => {
    expect(message("g2", create("n", "db", "row"))).toBe("you can view this page but not edit it");
    expect(message("owner", { kind: "setShare", pageId: "r1", userId: "g2", level: "view" })).toBe("share the row's database instead; a row isn't shared on its own");
    expect(code("owner", { kind: "setShare", pageId: "r1", userId: "g1", level: "edit" })).toBe("invalid");
  });

  it("says not found for a row in a database the writer can't see, not that it isn't a database", () => {
    expect(code("admin", create("n", "pdb", "row", "private"))).toBe("not_found");
    expect(code("g2", create("n", "pdb", "page"))).toBe("not_found");
  });
});

describe("edge cases", () => {
  it("treats a page with no kind, from before M3, as a plain page", () => {
    expect(page("x", null)).not.toHaveProperty("kind");
    expect(code("member", create("n", "a"))).toBe("ok");
    expect(code("member", create("n", "a", "page"))).toBe("ok");
  });

  it("lets a share on a row be removed, so one made before M3 PR 6a can still go", () => {
    expect(code("owner", { kind: "setShare", pageId: "r1", userId: "g2", level: null })).toBe("ok");
  });

  it("lets a row stay put when a move names its own database and section", () => {
    expect(code("member", { kind: "movePage", id: "r1", parentId: "db" })).toBe("ok");
    expect(code("member", { kind: "movePage", id: "r1", parentId: "db", scope: "workspace" })).toBe("ok");
  });

  it("refuses a row in a trashed database, as for any trashed parent", () => {
    const trashed = applyChange(world, "member", { kind: "trashPage", id: "db" }, "2026-12-10T12:00:00Z");
    const v = authorize(viewOf(trashed), "member", create("n", "db", "row"));
    expect(v).toEqual({ ok: false, code: "invalid", reason: "the parent is in the trash" });
  });
});

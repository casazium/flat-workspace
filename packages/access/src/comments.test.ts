import { describe, expect, it } from "vitest";
import { authorizeComment, mayReadComments, type CommentAction } from "./comments.ts";
import { MEMBERS, page, PAGES, SHARES } from "./fixture.ts";
import { guestLevel, higher, mayComment, rank } from "./pages.ts";
import { guestRowsFor } from "./guest.ts";
import { oracleGuestRows } from "./oracle.ts";
import type { Share } from "./types.ts";
import { makeWorld, viewOf } from "./view.ts";

/** The fixture with g2 able to comment on b and below (they view a), and a trashed page t. */
const SHARED: readonly Share[] = [...SHARES, { pageId: "b", userId: "g2", level: "comment" }];
const world = (shares: readonly Share[] = SHARED) =>
  viewOf(makeWorld({ pages: [...PAGES, page("t", null, { trashedAt: "2026-12-01T00:00:00Z" })], shares, members: MEMBERS, links: [], linksOff: [] }));

const ok = (actor: string, action: CommentAction) => authorizeComment(world(), actor, action);

describe("positive", () => {
  it("lets members, a guest with comment and a guest with edit write and resolve", () => {
    for (const [actor, pageId] of [["member", "a"], ["owner", "d"], ["admin", "c"], ["g2", "b"], ["g2", "c"], ["g1", "c"]] as const) {
      expect(ok(actor, { kind: "write", pageId })).toEqual({ ok: true });
      expect(ok(actor, { kind: "resolve", pageId })).toEqual({ ok: true });
    }
  });

  it("lets authors edit and delete their own, and owners and admins delete anyone's on workspace pages", () => {
    expect(ok("g2", { kind: "edit", pageId: "b", authorId: "g2" })).toEqual({ ok: true });
    expect(ok("g2", { kind: "delete", pageId: "b", authorId: "g2" })).toEqual({ ok: true });
    expect(ok("admin", { kind: "delete", pageId: "b", authorId: "g2" })).toEqual({ ok: true });
    expect(ok("owner", { kind: "delete", pageId: "a", authorId: "member" })).toEqual({ ok: true });
  });

  it("lets the owner of a Private page comment there", () => {
    expect(ok("member", { kind: "write", pageId: "mine2" })).toEqual({ ok: true });
  });

  it("lets anyone who can read a page read its threads", () => {
    const view = world();
    expect(["member", "owner", "g2"].map((u) => mayReadComments(view, u, "a"))).toEqual([true, true, true]);
    expect(mayReadComments(view, "g1", "b")).toBe(true);
  });

  it("gives a guest the highest level shared with them on the page or above it", () => {
    const view = world();
    expect(guestLevel(view, "g2", view.page("a")!)).toBe("view");
    expect(guestLevel(view, "g2", view.page("c")!)).toBe("comment");
    expect(guestLevel(view, "g1", view.page("c")!)).toBe("edit");
    const rows = guestRowsFor(view, ["a", "b", "c"]).filter((r) => r.userId === "g2");
    expect(rows.map((r) => [r.pageId, r.level])).toEqual([["a", "view"], ["b", "comment"], ["c", "comment"]]);
  });
});

describe("negative", () => {
  it("refuses a guest who can only view, as forbidden", () => {
    expect(ok("g2", { kind: "write", pageId: "a" })).toMatchObject({ ok: false, code: "forbidden" });
    expect(ok("g1", { kind: "resolve", pageId: "b" })).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("refuses, as not found, pages someone can't read: other people's Private pages, removed members, strangers, other workspaces", () => {
    for (const [actor, pageId] of [["admin", "mine"], ["gone", "a"], ["stranger", "a"], ["g2", "d"], ["member", "z"], ["member", "nope"]] as const) {
      expect(ok(actor, { kind: "write", pageId })).toMatchObject({ ok: false, code: "not_found" });
      expect(mayReadComments(world(), actor, pageId)).toBe(false);
    }
  });

  it("refuses changing someone else's comment, and deleting it unless an owner or admin", () => {
    expect(ok("admin", { kind: "edit", pageId: "b", authorId: "g2" })).toMatchObject({ ok: false, code: "forbidden" });
    expect(ok("member", { kind: "delete", pageId: "b", authorId: "g2" })).toMatchObject({ ok: false, code: "forbidden" });
    expect(ok("g1", { kind: "delete", pageId: "c", authorId: "member" })).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("refuses every write on a page in the trash, even to its author or an owner", () => {
    for (const action of [{ kind: "write", pageId: "t" }, { kind: "resolve", pageId: "t" }, { kind: "edit", pageId: "t", authorId: "owner" }, { kind: "delete", pageId: "t", authorId: "owner" }] as const) {
      expect(ok("owner", action)).toMatchObject({ ok: false, code: "forbidden", reason: "the page is in the trash" });
    }
    expect(mayReadComments(world(), "owner", "t")).toBe(true);
  });

  it("refuses an author who can no longer comment, even on their own comment", () => {
    const view = world(SHARES);
    expect(authorizeComment(view, "g2", { kind: "edit", pageId: "b", authorId: "g2" })).toMatchObject({ ok: false, code: "forbidden" });
    expect(authorizeComment(view, "g2", { kind: "delete", pageId: "b", authorId: "g2" })).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("edge cases", () => {
  it("ranks none, view, comment and edit in that order", () => {
    expect((["none", "view", "comment", "edit"] as const).map(rank)).toEqual([0, 1, 2, 3]);
    expect(higher("view", "comment")).toBe("comment");
    expect(higher("edit", "comment")).toBe("edit");
    expect(higher("none", "view")).toBe("view");
    expect([mayComment("none"), mayComment("view"), mayComment("comment"), mayComment("edit")]).toEqual([false, false, true, true]);
  });

  it("keeps the higher level whichever order the shares come in, and the oracle agrees", () => {
    for (const shares of [
      [...SHARES, { pageId: "a", userId: "g2", level: "comment" }, { pageId: "b", userId: "g2", level: "view" }],
      [...SHARES, { pageId: "b", userId: "g2", level: "view" }, { pageId: "a", userId: "g2", level: "comment" }],
    ] as Share[][]) {
      const w = makeWorld({ pages: PAGES, shares, members: MEMBERS, links: [], linksOff: [] });
      const view = viewOf(w);
      expect(guestLevel(view, "g2", view.page("c")!)).toBe("comment");
      expect(guestRowsFor(view, PAGES.map((p) => p.id))).toEqual(oracleGuestRows(w));
    }
  });

  it("lets an owner delete their own comment on a Private page, but nobody else reaches it", () => {
    expect(ok("admin", { kind: "delete", pageId: "theirs", authorId: "admin" })).toEqual({ ok: true });
    expect(ok("owner", { kind: "delete", pageId: "theirs", authorId: "admin" })).toMatchObject({ ok: false, code: "not_found" });
    // A page with others' comments, moved into an admin's Private section: they keep the comments but can't delete them.
    expect(ok("admin", { kind: "delete", pageId: "theirs", authorId: "m1" })).toMatchObject({ ok: false, code: "forbidden" });
  });
});

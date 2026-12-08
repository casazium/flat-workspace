import type { Page } from "@workspace/access";
import { describe, expect, it } from "vitest";
import { MAX_TITLE, memberChange, namedPage, namedWorkspace, Refusal, shareChanges, splitRowId, toChanges } from "./changes.ts";
import type { Op } from "./parse.ts";

/** What an uploaded row change means in packages/access's terms, without a database (M2 PRs 8a and 8b). */

const op = (o: Partial<Op> & Pick<Op, "op">): Op => ({ table: "page", id: "p1", data: {}, opId: "o", createdAt: 0, hash: "", ...o });
const page: Page = { id: "p1", workspaceId: "w1", scope: "workspace", ownerId: null, createdBy: "u1", parentId: "top", title: "T", icon: null, sortKey: "a", trashedAt: null };
const trashed: Page = { ...page, trashedAt: "2026-01-01T00:00:00.000000Z" };
const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e instanceof Refusal ? e.code : String(e);
  }
  return "no refusal";
};

describe("positive", () => {
  it("makes a PUT a new page, with defaults for what it leaves out", () => {
    expect(toChanges("u1", op({ op: "PUT", data: { workspace_id: "w1", sort_key: "a" } }), undefined)).toEqual([
      { kind: "createPage", page: { id: "p1", workspaceId: "w1", parentId: null, scope: "workspace", title: "", icon: null, sortKey: "a" } },
    ]);
  });

  it("splits a PATCH into restore, move, update and trash, in that order", () => {
    expect(toChanges("u1", op({ op: "PATCH", data: { trashed_at: null, parent_id: null, title: "x", sort_key: "b" } }), trashed).map((c) => c.kind)).toEqual([
      "restorePage",
      "movePage",
      "updatePage",
    ]);
    expect(toChanges("u1", op({ op: "PATCH", data: { icon: "i", trashed_at: "anything" } }), page).map((c) => c.kind)).toEqual(["updatePage", "trashPage"]);
  });

  it("makes a change of section a move that keeps the parent, and a DELETE a delete", () => {
    expect(toChanges("u1", op({ op: "PATCH", data: { scope: "private" } }), page)).toEqual([{ kind: "movePage", id: "p1", parentId: "top", scope: "private" }]);
    expect(toChanges("u1", op({ op: "DELETE" }), page)).toEqual([{ kind: "deletePage", id: "p1" }]);
  });

  it("makes a share's PUT and PATCH set its level, and its DELETE remove it", () => {
    const put = op({ op: "PUT", table: "page_share", id: "g1:p1", data: { page_id: "p1", user_id: "g1", level: "view" } });
    expect(shareChanges(put, true)).toEqual([{ kind: "setShare", pageId: "p1", userId: "g1", level: "view" }]);
    expect(shareChanges(op({ op: "PATCH", table: "page_share", id: "g1:p1", data: { level: "edit" } }), true)).toEqual([{ kind: "setShare", pageId: "p1", userId: "g1", level: "edit" }]);
    expect(shareChanges(op({ op: "DELETE", table: "page_share", id: "g1:p1" }), true)).toEqual([{ kind: "setShare", pageId: "p1", userId: "g1", level: null }]);
  });

  it("makes a membership's PATCH a role change and its DELETE a removal that keeps the links named", () => {
    expect(memberChange(op({ op: "PATCH", table: "workspace_member", id: "u2:w1", data: { role: "admin", workspace_id: "w1" } }))).toEqual({ kind: "setRole", workspaceId: "w1", userId: "u2", role: "admin" });
    expect(memberChange(op({ op: "DELETE", table: "workspace_member", id: "u2:w1", keepLinks: ["l1"] }))).toEqual({ kind: "setRole", workspaceId: "w1", userId: "u2", role: null, keepLinks: ["l1"] });
  });

  it("names the page or workspace each kind of row is about", () => {
    expect([namedPage(op({ op: "PATCH", id: "p1" })), namedPage(op({ op: "PATCH", table: "guest_page", id: "g:p2" })), namedPage(op({ op: "PATCH", table: "page_share", id: "g:p3" }))]).toEqual(["p1", "p2", "p3"]);
    expect([namedPage(op({ op: "PATCH", table: "workspace_member", id: "u:w" })), namedWorkspace(op({ op: "PATCH", table: "workspace_member", id: "u:w" })), namedWorkspace(op({ op: "PATCH", id: "p1" }))]).toEqual([undefined, "w", undefined]);
  });

  it("maps a guest's own row to its page and ignores the derived columns", () => {
    const changes = toChanges("g1", op({ op: "PATCH", table: "guest_page", id: "g1:p1", data: { title: "x", level: "view", user_id: "g1", page_id: "p1" } }), page);
    expect(changes).toEqual([{ kind: "updatePage", id: "p1", title: "x" }]);
  });
});

describe("negative", () => {
  it.each([
    ["a column the client may not set", { created_by: "u2" }],
    ["an owner", { owner_id: "u1" }],
    ["a title too long", { title: "x".repeat(MAX_TITLE + 1) }],
    ["a title that isn't text", { title: 5 }],
    ["an unpaired surrogate", { title: "\udc00" }],
    ["an empty icon", { icon: "" }],
    ["a sort key of null", { sort_key: null }],
    ["a parent that isn't an id", { parent_id: "a b" }],
    ["a section that doesn't exist", { scope: "team" }],
    ["another workspace", { workspace_id: "w2" }],
  ])("refuses a PATCH with %s", (_, data) => {
    expect(code(() => toChanges("u1", op({ op: "PATCH", data }), page))).toBe("invalid");
  });

  it("refuses a share or membership with a bad value, a column it doesn't have, or a mismatched id", () => {
    const share = (data: Record<string, unknown>) => code(() => shareChanges(op({ op: "PUT", table: "page_share", id: "g1:p1", data }), true));
    expect([share({ level: "admin" }), share({}), share({ level: "view", user_id: "g2" }), share({ level: "view", created_at: "x" })]).toEqual(["invalid", "invalid", "invalid", "invalid"]);
    const member = (o: Partial<Op>) => code(() => memberChange(op({ op: "PATCH", table: "workspace_member", id: "u2:w1", ...o })));
    expect([member({ data: { role: "boss" } }), member({ data: {} }), member({ op: "PUT", data: { role: "member" } }), member({ data: { removed_at: null } })]).toEqual(["invalid", "invalid", "invalid", "invalid"]);
    expect(code(() => shareChanges(op({ op: "DELETE", table: "page_share", id: "g1:p1", keepLinks: [] }), true))).toBe("invalid");
    expect(code(() => toChanges("u1", op({ op: "PATCH", data: { title: "x" }, keepLinks: ["l1"] }), page))).toBe("invalid");
  });

  it("refuses a PUT without a workspace or sort key, or already in the trash", () => {
    expect(code(() => toChanges("u1", op({ op: "PUT", data: { sort_key: "a" } }), undefined))).toBe("invalid");
    expect(code(() => toChanges("u1", op({ op: "PUT", data: { workspace_id: "w1" } }), undefined))).toBe("invalid");
    expect(code(() => toChanges("u1", op({ op: "PUT", data: { workspace_id: "w1", sort_key: "a", trashed_at: "x" } }), undefined))).toBe("invalid");
  });

  it("refuses a guest's write to a row that isn't theirs, and a guest row moved into Private", () => {
    expect(code(() => toChanges("g1", op({ op: "PATCH", table: "guest_page", id: "g2:p1", data: {} }), page))).toBe("not_found");
    expect(code(() => toChanges("g1", op({ op: "PATCH", table: "guest_page", id: "g1:", data: {} }), page))).toBe("not_found");
    expect(code(() => toChanges("g1", op({ op: "PATCH", table: "guest_page", id: "g1:p1", data: { scope: "private" } }), page))).toBe("forbidden");
  });
});

describe("edge cases", () => {
  it("makes a PATCH that changes nothing no change at all", () => {
    expect(toChanges("u1", op({ op: "PATCH", data: {} }), page)).toEqual([]);
    expect(toChanges("u1", op({ op: "PATCH", data: { parent_id: "top", scope: "workspace", trashed_at: null, workspace_id: "w1" } }), page)).toEqual([]);
    expect(toChanges("u1", op({ op: "PATCH", data: { trashed_at: "x" } }), trashed)).toEqual([]);
  });

  it("turns a PATCH of a page the writer can't see into a change authorize answers 'not found'", () => {
    expect(toChanges("u1", op({ op: "PATCH", data: { title: "x".repeat(MAX_TITLE + 1) } }), undefined)).toEqual([{ kind: "updatePage", id: "p1", title: "" }]);
  });

  it("takes a null title as empty, a null icon as none, and the longest title", () => {
    expect(toChanges("u1", op({ op: "PATCH", data: { title: null, icon: null } }), page)).toEqual([{ kind: "updatePage", id: "p1", title: "", icon: null }]);
    expect(toChanges("u1", op({ op: "PATCH", data: { title: "t".repeat(MAX_TITLE) } }), page)).toHaveLength(1);
  });

  it("splits row ids at the first colon only, and finds nothing in ids with an empty side", () => {
    expect(splitRowId("u1:p:x")).toEqual({ userId: "u1", rest: "p:x" });
    expect([splitRowId("u1:"), splitRowId(":p1"), splitRowId("nocolon")]).toEqual([undefined, undefined, undefined]);
    expect(code(() => memberChange(op({ op: "DELETE", table: "workspace_member", id: "u1:" })))).toBe("not_found");
    expect(code(() => shareChanges(op({ op: "DELETE", table: "page_share", id: ":p1" }), true))).toBe("not_found");
  });

  it("turns any share of a page the writer can't see into a change authorize answers 'not found'", () => {
    expect(shareChanges(op({ op: "PUT", table: "page_share", id: "g1:p1", data: { level: "nonsense" } }), false)).toEqual([{ kind: "setShare", pageId: "p1", userId: "g1", level: null }]);
  });

  it("lets a guest's row name the workspace it is already in", () => {
    expect(toChanges("g1", op({ op: "PATCH", table: "guest_page", id: "g1:p1", data: { workspace_id: "w1", scope: "workspace" } }), page)).toEqual([]);
  });
});

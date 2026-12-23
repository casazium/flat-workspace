import type { Page } from "@workspace/access";
import { describe, expect, it } from "vitest";
import { linkChanges, MAX_TITLE, memberChange, namedLink, namedPage, namedWorkspace, Refusal, shareChanges, splitRowId, toChanges, workspaceChanges } from "./changes.ts";
import type { Op } from "./parse.ts";

/** What an uploaded row change means in packages/access's terms, without a database (M2 PRs 8a, 8b and 12a). */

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

  it("makes a link's PUT a new link with its hash, and a PATCH that sets revoked_at a revocation", () => {
    const hash = "0123456789abcdef".repeat(4);
    expect(linkChanges("u1", op({ op: "PUT", table: "page_link", id: "l1", data: { page_id: "p1", token_hash: hash, workspace_id: "w1", created_by: "u1", created_at: "x" } }), true, { pageWorkspace: "w1" })).toEqual({
      changes: [{ kind: "createLink", id: "l1", pageId: "p1" }],
      tokenHash: hash,
    });
    expect(linkChanges("u1", op({ op: "PATCH", table: "page_link", id: "l1", data: { revoked_at: "2026-12-09T12:00:00Z" } }), true)).toEqual({ changes: [{ kind: "revokeLink", id: "l1" }] });
  });

  it("makes a workspace's PATCH of links_enabled the switch, from booleans or SQLite's 0 and 1", () => {
    const sw = (value: unknown) => workspaceChanges(op({ op: "PATCH", table: "workspace", id: "w1", data: { links_enabled: value } }), true);
    expect([sw(true), sw(1), sw(false), sw(0)].flat().map((c) => c.kind === "setLinks" && c.enabled)).toEqual([true, true, false, false]);
    expect(workspaceChanges(op({ op: "PATCH", table: "workspace", id: "w1", data: { name: " New  name ", links_enabled: 0 } }), true)).toEqual([
      { kind: "setLinks", workspaceId: "w1", enabled: false },
      { kind: "renameWorkspace", workspaceId: "w1", name: "New name" },
    ]);
  });

  it("names the page a new link is on, the link a revocation is about, and the workspace a switch is in", () => {
    const put = op({ op: "PUT", table: "page_link", id: "l1", data: { page_id: "p9" } });
    const patch = op({ op: "PATCH", table: "page_link", id: "l1", data: { revoked_at: "t" } });
    expect([namedPage(put), namedLink(put), namedPage(patch), namedLink(patch)]).toEqual(["p9", undefined, undefined, "l1"]);
    expect([namedWorkspace(op({ op: "PATCH", table: "workspace", id: "w7" })), namedLink(op({ op: "PATCH", id: "p1" }))]).toEqual(["w7", undefined]);
  });

  it("maps a guest's own row to its page and ignores the derived columns", () => {
    const changes = toChanges("g1", op({ op: "PATCH", table: "guest_page", id: "g1:p1", data: { title: "x", level: "view", user_id: "g1", page_id: "p1" } }), page);
    expect(changes).toEqual([{ kind: "updatePage", id: "p1", title: "x" }]);
  });
});

describe("positive, a new page's maker (decision 0134)", () => {
  it("takes a new page that names its own maker, and leaves the maker to the session", () => {
    const data = { workspace_id: "w1", title: "T", sort_key: "a" };
    const plain = toChanges("u1", op({ op: "PUT", id: "p9", data }), undefined);
    expect(plain.map((c) => c.kind)).toEqual(["createPage"]);
    expect(toChanges("u1", op({ op: "PUT", id: "p9", data: { ...data, created_by: "u1" } }), undefined)).toEqual(plain);
  });
});

describe("negative, a new page's maker", () => {
  it.each(["u2", "", null, 1, ["u1"]])("refuses a new page that says %j made it", (created_by) => {
    expect(code(() => toChanges("u1", op({ op: "PUT", id: "p9", data: { workspace_id: "w1", sort_key: "a", created_by } }), undefined))).toBe("invalid");
  });
});

describe("edge cases, a new page's maker", () => {
  it("refuses a maker on a change to a page, and on a guest's row, even the writer's own", () => {
    expect(code(() => toChanges("u1", op({ op: "PATCH", data: { created_by: "u1" } }), page))).toBe("invalid");
    const guests = (extra: Record<string, unknown>) => () => toChanges("g1", op({ op: "PUT", table: "guest_page", id: "g1:p9", data: { workspace_id: "w1", sort_key: "a", ...extra } }), undefined);
    expect(guests({})().map((c) => c.kind)).toEqual(["createPage"]);
    expect(code(guests({ created_by: "g1" }))).toBe("invalid");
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

  it("refuses link writes that change anything but revoked_at, delete, or bring a link back", () => {
    const patch = (data: Record<string, unknown>, revoked = false) => code(() => linkChanges("u1", op({ op: "PATCH", table: "page_link", id: "l1", data }), true, { revoked }));
    expect([patch({ page_id: "p2" }), patch({ revoked_at: "t", page_id: "p2" }), patch({}), patch({ revoked_at: 1 }), patch({ revoked_at: "" }), patch({ revoked_at: null }, true)]).toEqual(
      Array(6).fill("invalid"),
    );
    expect(code(() => linkChanges("u1", op({ op: "DELETE", table: "page_link", id: "l1" }), true))).toBe("invalid");
    expect(code(() => linkChanges("u1", op({ op: "PATCH", table: "page_link", id: "l1", data: { revoked_at: "t" }, keepLinks: [] }), true))).toBe("invalid");
  });

  it("refuses a new link with a bad hash, already revoked, or naming another maker or workspace", () => {
    const put = (data: Record<string, unknown>) => code(() => linkChanges("u1", op({ op: "PUT", table: "page_link", id: "l1", data: { page_id: "p1", token_hash: "a".repeat(64), ...data } }), true, { pageWorkspace: "w1" }));
    expect([put({ token_hash: "A".repeat(64) }), put({ token_hash: 7 }), put({ revoked_at: "t" }), put({ created_by: "u2" }), put({ workspace_id: "w2" }), put({ extra: 1 })]).toEqual(Array(6).fill("invalid"));
  });

  it("refuses workspace writes other than the switch and the name", () => {
    const ws = (o: Partial<Op> & Pick<Op, "op">) => code(() => workspaceChanges(op({ table: "workspace", id: "w1", ...o }), true));
    expect([
      ws({ op: "PUT", data: { links_enabled: 1 } }),
      ws({ op: "DELETE" }),
      ws({ op: "PATCH", data: { slack_team: "x" } }),
      ws({ op: "PATCH", data: {} }),
      ws({ op: "PATCH", data: { links_enabled: "1" } }),
      ws({ op: "PATCH", data: { links_enabled: 1 }, keepLinks: [] }),
    ]).toEqual(Array(6).fill("invalid"));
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

  it("turns any link or switch write the writer can't see into a change authorize answers 'not found'", () => {
    const bad = { page_id: "p1", token_hash: "nope", colour: "red" };
    expect(linkChanges("u1", op({ op: "PUT", table: "page_link", id: "l1", data: bad }), false)).toEqual({ changes: [{ kind: "createLink", id: "l1", pageId: "p1" }] });
    expect(linkChanges("u1", op({ op: "PUT", table: "page_link", id: "l1", data: { page_id: 5 } }), false)).toEqual({ changes: [{ kind: "createLink", id: "l1", pageId: "" }] });
    expect(linkChanges("u1", op({ op: "DELETE", table: "page_link", id: "l1" }), false)).toEqual({ changes: [{ kind: "revokeLink", id: "l1" }] });
    expect(workspaceChanges(op({ op: "DELETE", table: "workspace", id: "w1" }), false)).toEqual([{ kind: "setLinks", workspaceId: "w1", enabled: true }]);
  });

  it("makes clearing revoked_at on a live link no change, and revoking a revoked one a change authorize still checks", () => {
    expect(linkChanges("u1", op({ op: "PATCH", table: "page_link", id: "l1", data: { revoked_at: null } }), true)).toEqual({ changes: [] });
    expect(linkChanges("u1", op({ op: "PATCH", table: "page_link", id: "l1", data: { revoked_at: "t" } }), true, { revoked: true })).toEqual({ changes: [{ kind: "revokeLink", id: "l1" }] });
  });

  it("lets a guest's row name the workspace it is already in", () => {
    expect(toChanges("g1", op({ op: "PATCH", table: "guest_page", id: "g1:p1", data: { workspace_id: "w1", scope: "workspace" } }), page)).toEqual([]);
  });
});

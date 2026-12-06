import { describe, expect, it } from "vitest";
import { guestVisibility, type OraclePage } from "./oracle.ts";

const page = (id: string, parent: string | null, extra: Partial<OraclePage> = {}): OraclePage => ({
  id,
  workspace_id: "w",
  scope: "workspace",
  parent_id: parent,
  title: id,
  sort_key: "a",
  trashed: false,
  ...extra,
});
// root ─ a ─ a1
//      └ b
const tree = [page("root", null), page("a", "root"), page("a1", "a"), page("b", "root")];
const guest = (user: string) => ({ workspace_id: "w", user_id: user, role: "guest" });
const levels = (rows: ReturnType<typeof guestVisibility>) => rows.map((r) => `${r.id}=${r.level}`);

describe("positive", () => {
  it("shows a shared page and everything under it, and nothing above or beside it", () => {
    expect(levels(guestVisibility(tree, [{ page_id: "a", user_id: "g", level: "view" }], [guest("g")]))).toEqual(["g:a=view", "g:a1=view"]);
  });

  it("lets edit win over view, whichever is higher in the tree", () => {
    const viewAbove = guestVisibility(tree, [{ page_id: "root", user_id: "g", level: "view" }, { page_id: "a", user_id: "g", level: "edit" }], [guest("g")]);
    expect(levels(viewAbove)).toEqual(["g:a=edit", "g:a1=edit", "g:b=view", "g:root=view"]);
    const editAbove = guestVisibility(tree, [{ page_id: "root", user_id: "g", level: "edit" }, { page_id: "a", user_id: "g", level: "view" }], [guest("g")]);
    expect(levels(editAbove)).toEqual(["g:a=edit", "g:a1=edit", "g:b=edit", "g:root=edit"]);
  });

  it("carries the sidebar's columns", () => {
    const [row] = guestVisibility([page("p", null, { title: "T", sort_key: "k", trashed: true })], [{ page_id: "p", user_id: "g", level: "edit" }], [guest("g")]);
    expect(row).toEqual({ id: "g:p", user_id: "g", page_id: "p", level: "edit", title: "T", parent_id: null, sort_key: "k", trashed: true });
  });
});

describe("negative", () => {
  it("gives members, admins, owners and non-members no rows, even with a share", () => {
    const shares = ["m", "o", "x"].map((u) => ({ page_id: "a", user_id: u, level: "edit" as const }));
    const members = [{ workspace_id: "w", user_id: "m", role: "member" }, { workspace_id: "w", user_id: "o", role: "owner" }];
    expect(guestVisibility(tree, shares, members)).toEqual([]);
  });

  it("never shows Private pages, even under a share", () => {
    const pages = [page("a", null), page("p", "a", { scope: "private" })];
    expect(levels(guestVisibility(pages, [{ page_id: "a", user_id: "g", level: "view" }], [guest("g")]))).toEqual(["g:a=view"]);
  });

  it("ignores a guest of another workspace", () => {
    expect(guestVisibility(tree, [{ page_id: "a", user_id: "g", level: "view" }], [{ workspace_id: "other", user_id: "g", role: "guest" }])).toEqual([]);
  });
});

describe("edge cases", () => {
  it("returns nothing for no pages or no shares", () => {
    expect(guestVisibility([], [], [])).toEqual([]);
    expect(guestVisibility(tree, [], [guest("g")])).toEqual([]);
  });

  it("stops on a parent cycle in bad data instead of looping", () => {
    const loop = [page("x", "y"), page("y", "x")];
    expect(levels(guestVisibility(loop, [{ page_id: "x", user_id: "g", level: "view" }], [guest("g")]))).toEqual(["g:x=view", "g:y=view"]);
  });

  it("handles a missing parent and several guests on one page, sorted by id", () => {
    const pages = [page("orphan", "gone")];
    const shares = [{ page_id: "orphan", user_id: "z", level: "view" as const }, { page_id: "orphan", user_id: "a", level: "edit" as const }];
    expect(levels(guestVisibility(pages, shares, [guest("a"), guest("z")]))).toEqual(["a:orphan=edit", "z:orphan=view"]);
  });

  it("walks a deep chain", () => {
    const chain = Array.from({ length: 500 }, (_, i) => page(`p${i}`, i === 0 ? null : `p${i - 1}`));
    expect(guestVisibility(chain, [{ page_id: "p0", user_id: "g", level: "view" }], [guest("g")])).toHaveLength(500);
  });
});

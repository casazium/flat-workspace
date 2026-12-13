import { describe, expect, it } from "vitest";
import { sqliteRows } from "./testing.ts";

/**
 * Pages of each kind in the sidebar's reads (M3 PR 3): databases are listed and marked, their rows are not, so a
 * 10,000-row database doesn't flood the sidebar; a trashed row is in the trash, where it can be restored.
 */
function world() {
  const rows = sqliteRows();
  const page = (id: string, over: Record<string, string | null> = {}) =>
    rows.put("page", { id, workspace_id: "w_1", parent_id: null, scope: "workspace", kind: null, title: id, icon: null, sort_key: id, trashed_at: null, created_by: "u_1", ...over });
  return { rows, page };
}

describe("positive", () => {
  it("lists pages and databases, marking databases, and leaves out rows, in both sections", async () => {
    const { rows, page } = world();
    page("a_page");
    page("b_db", { kind: "database" });
    page("c_row", { kind: "row", parent_id: "b_db" });
    page("d_page", { kind: "page" });
    page("e_mine", { kind: "database", scope: "private" });
    page("f_mine_row", { kind: "row", parent_id: "e_mine", scope: "private" });
    expect((await rows.pages("w_1")).map((p) => [p.id, p.kind])).toEqual([
      ["a_page", undefined],
      ["b_db", "database"],
      ["d_page", undefined],
    ]);
    expect((await rows.privatePages("w_1")).map((p) => [p.id, p.kind])).toEqual([["e_mine", "database"]]);
  });

  it("puts a trashed row in the trash as a row", async () => {
    const { rows, page } = world();
    page("b_db", { kind: "database" });
    page("c_row", { kind: "row", parent_id: "b_db", trashed_at: "2026-12-10T00:00:00Z" });
    expect((await rows.trash("w_1")).map((p) => [p.id, p.kind])).toEqual([["c_row", "row"]]);
  });
});

describe("negative", () => {
  it("reads a kind it doesn't know as a plain page, and a guest's rows without one", async () => {
    const { rows, page } = world();
    page("a_future", { kind: "hologram" });
    rows.put("guest_page", { id: "u_1:g", user_id: "u_1", page_id: "g", workspace_id: "w_1", level: "view", title: "G", icon: null, parent_id: null, sort_key: "z", trashed_at: null });
    const read = await rows.pages("w_1");
    expect(read.map((p) => p.id)).toEqual(["a_future", "g"]);
    for (const p of read) expect(p).not.toHaveProperty("kind");
  });
});

describe("edge cases", () => {
  it("lists a page whose kind is null, and still not a row", async () => {
    const { rows, page } = world();
    page("b_db", { kind: "database" });
    page("c_row", { kind: "row", parent_id: "b_db" });
    page("d_null", { kind: null });
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["b_db", "d_null"]);
  });
});

describe("positive, row titles for search (M1b PR 2)", () => {
  it("lists every live row of the workspace with its database, in both sections", async () => {
    const { rows, page } = world();
    page("b_db", { kind: "database" });
    page("c_row", { kind: "row", parent_id: "b_db", title: "Acme" });
    page("e_mine", { kind: "database", scope: "private" });
    page("f_row", { kind: "row", parent_id: "e_mine", scope: "private", icon: "🧾" });
    expect((await rows.rowTitles("w_1")).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "c_row", title: "Acme", icon: null, parentId: "b_db" },
      { id: "f_row", title: "f_row", icon: "🧾", parentId: "e_mine" },
    ]);
  });
});

describe("negative, row titles for search", () => {
  it("leaves out trashed rows, plain pages, other workspaces' rows, and rows without a database", async () => {
    const { rows, page } = world();
    page("b_db", { kind: "database" });
    page("t_row", { kind: "row", parent_id: "b_db", trashed_at: "2026-12-10T00:00:00Z" });
    page("plain", { parent_id: "b_db" });
    page("far_row", { kind: "row", parent_id: "b_db", workspace_id: "w_2" });
    page("lost_row", { kind: "row" });
    expect(await rows.rowTitles("w_1")).toEqual([]);
  });
});

describe("edge cases, row titles for search", () => {
  it("reads a row with no title as untitled text, not null", async () => {
    const { rows, page } = world();
    page("b_db", { kind: "database" });
    page("n_row", { kind: "row", parent_id: "b_db", title: null });
    expect(await rows.rowTitles("w_1")).toEqual([{ id: "n_row", title: "", icon: null, parentId: "b_db" }]);
  });
});

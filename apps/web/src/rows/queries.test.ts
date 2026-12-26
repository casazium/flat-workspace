import { describe, expect, it } from "vitest";
import { sqliteRows, type FakeRows } from "./testing.ts";

/** The app's queries on real SQLite (node:sqlite), over tables shaped as PowerSync's views. */
type PageRow = { id: string; level?: string; workspace_id?: string; parent_id?: string | null; scope?: string; kind?: string; title?: string | null; icon?: string | null; sort_key?: string | null; trashed_at?: string | null };
const addPage = (rows: FakeRows, p: PageRow) =>
  rows.put("page", { workspace_id: "w_1", parent_id: null, scope: "workspace", title: "T", icon: null, sort_key: "a", trashed_at: null, created_by: "u_1", ...p });
const addGuestPage = (rows: FakeRows, p: PageRow & { page_id: string }) =>
  rows.put("guest_page", { user_id: "u_g", workspace_id: "w_1", level: "view", parent_id: null, title: "G", icon: null, sort_key: "a", trashed_at: null, ...p });
const member = (rows: FakeRows, workspace: string, user: string, role: string, name: string | null = null) => {
  rows.put("workspace_member", { id: `m_${workspace}_${user}`, workspace_id: workspace, user_id: user, role });
  if (name !== null) rows.put("profile", { id: user, name });
};

/** What the trash counts inside a page. */
const inside = (pages: number, tables = 0, rows = 0) => ({ pages, tables, rows });

describe("positive", () => {
  it("lists the user's workspaces with their role, by name", async () => {
    const rows = sqliteRows();
    rows.put("workspace", { id: "w_1", name: "Studio", links_enabled: 1 });
    rows.put("workspace", { id: "w_2", name: "Atelier", links_enabled: 0 });
    member(rows, "w_1", "u_1", "owner");
    member(rows, "w_2", "u_1", "guest");
    member(rows, "w_1", "u_2", "member");
    expect(await rows.workspaces("u_1")).toEqual([
      { id: "w_2", name: "Atelier", role: "guest" },
      { id: "w_1", name: "Studio", role: "owner" },
    ]);
    expect(await rows.workspaces("u_2")).toEqual([{ id: "w_1", name: "Studio", role: "member" }]);
  });

  it("lists a workspace's live pages for the sidebar, in order, as the app's Page", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_b", title: "Beta", sort_key: "b", parent_id: "p_a", icon: "🧪" });
    addPage(rows, { id: "p_a", title: "Alpha", sort_key: "a" });
    expect(await rows.pages("w_1")).toEqual([
      { id: "p_a", parentId: null, title: "Alpha", icon: null, sortKey: "a", trashedAt: null },
      { id: "p_b", parentId: "p_a", title: "Beta", icon: "🧪", sortKey: "b", trashedAt: null },
    ]);
  });

  it("leaves out every page under a trashed page, before the server's trash of them arrives, and brings them back on restore", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_a", sort_key: "a" });
    addPage(rows, { id: "p_b", parent_id: "p_a", sort_key: "b" });
    addPage(rows, { id: "p_c", parent_id: "p_b", sort_key: "c" });
    addPage(rows, { id: "p_d", sort_key: "d" });
    await rows.writes.trash("p_a");
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_d"]);
    await rows.writes.restore("p_a");
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_a", "p_b", "p_c", "p_d"]);
  });

  it("lists a guest's shared pages from guest_page, by the page's id", async () => {
    const rows = sqliteRows();
    addGuestPage(rows, { id: "g_1", page_id: "p_shared", title: "Shared", sort_key: "m" });
    expect(await rows.pages("w_1")).toEqual([{ id: "p_shared", parentId: null, title: "Shared", icon: null, sortKey: "m", trashedAt: null }]);
  });

  it("lists the trash most recently trashed first", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_old", trashed_at: "2026-12-01T00:00:00Z" });
    addPage(rows, { id: "p_new", trashed_at: "2026-12-07T00:00:00Z" });
    addPage(rows, { id: "p_live" });
    addGuestPage(rows, { id: "g", page_id: "p_g", trashed_at: "2026-12-04T00:00:00Z" });
    expect((await rows.trash("w_1")).map((p) => p.id)).toEqual(["p_new", "p_g", "p_old"]);
  });

  it("lists a page trashed with those inside it once, counting them at any depth, for a member and a guest", async () => {
    const rows = sqliteRows();
    const at = "2026-12-07T00:00:00Z";
    addPage(rows, { id: "p_a", trashed_at: at });
    addPage(rows, { id: "p_a1", parent_id: "p_a", trashed_at: at });
    addPage(rows, { id: "p_a2", parent_id: "p_a", trashed_at: at });
    addPage(rows, { id: "p_a11", parent_id: "p_a1", trashed_at: at });
    addPage(rows, { id: "p_b", trashed_at: at });
    addGuestPage(rows, { id: "g", page_id: "p_g", trashed_at: at });
    addGuestPage(rows, { id: "g1", page_id: "p_g1", parent_id: "p_g", trashed_at: at });
    addGuestPage(rows, { id: "g2", page_id: "p_g2", parent_id: "p_g1", trashed_at: at });
    expect((await rows.trash("w_1")).map((p) => [p.id, p.inside]).sort()).toEqual([["p_a", inside(3)], ["p_b", inside(0)], ["p_g", inside(2)]]);
  });

  it("lists a guest's trashed database once, not its rows too, alone or inside a trashed page", async () => {
    const rows = sqliteRows();
    const at = "2026-12-07T00:00:00Z";
    addGuestPage(rows, { id: "g", page_id: "p_db", kind: "database", trashed_at: at });
    addGuestPage(rows, { id: "g1", page_id: "p_g", trashed_at: at });
    addGuestPage(rows, { id: "g2", page_id: "p_in", parent_id: "p_g", kind: "database" });
    for (const [id, parent_id] of [["r_1", "p_db"], ["r_2", "p_db"], ["r_3", "p_in"]] as const) addPage(rows, { id, parent_id, kind: "row", trashed_at: parent_id === "p_db" || id === "r_3" ? at : null });
    expect((await rows.trash("w_1")).map((p) => p.id).sort()).toEqual(["p_db", "p_g"]);
    // Its own rows, and those of a table deeper in: a guest has the table as a guest's page, and its rows as pages.
    expect(new Map((await rows.trash("w_1")).map((p) => [p.id, p.inside]))).toEqual(new Map([["p_db", inside(0, 0, 2)], ["p_g", inside(0, 1, 1)]]));
  });

  it("lists the reader's live Private pages apart from the workspace's, and marks Private pages in the trash (M2 PR 10c)", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_w", title: "Shared", sort_key: "a" });
    addPage(rows, { id: "p_mine", scope: "private", title: "Draft", sort_key: "c" });
    addPage(rows, { id: "p_sub", scope: "private", parent_id: "p_mine", title: "Notes", sort_key: "b" });
    addPage(rows, { id: "p_gone", scope: "private", trashed_at: "2026-12-08T00:00:00Z" });
    addPage(rows, { id: "p_wgone", trashed_at: "2026-12-07T00:00:00Z" });
    addGuestPage(rows, { id: "g", page_id: "p_g", trashed_at: "2026-12-06T00:00:00Z" });
    expect(await rows.privatePages("w_1")).toEqual([
      { id: "p_sub", parentId: "p_mine", title: "Notes", icon: null, sortKey: "b", trashedAt: null },
      { id: "p_mine", parentId: null, title: "Draft", icon: null, sortKey: "c", trashedAt: null },
    ]);
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_w"]);
    expect((await rows.trash("w_1")).map((p) => [p.id, p.private])).toEqual([
      ["p_gone", true],
      ["p_wgone", false],
      ["p_g", false],
    ]);
  });

  it("lists a workspace's members for the members screen: owners, admins, members, then guests, each by name (M2 PR 11a)", async () => {
    const rows = sqliteRows();
    member(rows, "w_1", "u_g", "guest", "Zed");
    member(rows, "w_1", "u_m2", "member", "Bo");
    member(rows, "w_1", "u_m1", "member", "Al");
    member(rows, "w_1", "u_a", "admin", "Cy");
    member(rows, "w_1", "u_o", "owner", "Dee");
    expect(await rows.members("w_1")).toEqual([
      { id: "m_w_1_u_o", userId: "u_o", name: "Dee", role: "owner" },
      { id: "m_w_1_u_a", userId: "u_a", name: "Cy", role: "admin" },
      { id: "m_w_1_u_m1", userId: "u_m1", name: "Al", role: "member" },
      { id: "m_w_1_u_m2", userId: "u_m2", name: "Bo", role: "member" },
      { id: "m_w_1_u_g", userId: "u_g", name: "Zed", role: "guest" },
    ]);
  });

  it("names the workspace's people and M1's members for mentions, and lets a new mention pick only people", async () => {
    const rows = sqliteRows();
    member(rows, "w_1", "u_1", "owner", "Ada");
    member(rows, "w_1", "u_2", "member", "Bo");
    rows.put("legacy_member", { id: "m_old", workspace_id: "w_1", name: "Cy", account_id: null });
    expect(await rows.people("w_1")).toEqual([
      { id: "u_1", name: "Ada" },
      { id: "u_2", name: "Bo" },
      { id: "m_old", name: "Cy", pickable: false },
    ]);
  });

  it("shows an M1 member linked to an account by the account's name (M2 PR 13b)", async () => {
    const rows = sqliteRows();
    member(rows, "w_1", "u_1", "owner", "Ada");
    member(rows, "w_1", "u_new", "member", "Zoë Quinn");
    rows.put("legacy_member", { id: "m_zoe", workspace_id: "w_1", name: "Zoe", account_id: "u_new" });
    expect(await rows.people("w_1")).toEqual([
      { id: "u_1", name: "Ada" },
      // Same name: by id.
      { id: "m_zoe", name: "Zoë Quinn", pickable: false },
      { id: "u_new", name: "Zoë Quinn" },
    ]);
    // A rename of the account reaches the old mentions too.
    rows.put("profile", { id: "u_new", name: "Zoë Q." });
    expect((await rows.people("w_1")).find((p) => p.id === "m_zoe")).toEqual({ id: "m_zoe", name: "Zoë Q.", pickable: false });
  });

  it("gives every page id on the device, members' and guests', in any workspace, trashed or not", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_1" });
    addPage(rows, { id: "p_2", workspace_id: "w_9", trashed_at: "2026-12-01T00:00:00Z" });
    addPage(rows, { id: "p_private", scope: "private" });
    addGuestPage(rows, { id: "g_1", page_id: "p_3" });
    expect([...(await rows.pageIds())].sort()).toEqual(["p_1", "p_2", "p_3", "p_private"]);
  });
});

describe("negative", () => {
  it("leaves out other workspaces' pages, Private pages, and trashed pages from the sidebar", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_keep" });
    addPage(rows, { id: "p_other", workspace_id: "w_2" });
    addPage(rows, { id: "p_private", scope: "private" });
    addPage(rows, { id: "p_trashed", trashed_at: "2026-12-01T00:00:00Z" });
    addGuestPage(rows, { id: "g_other", page_id: "p_g_other", workspace_id: "w_2" });
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_keep"]);
    expect((await rows.trash("w_1")).map((p) => p.id)).toEqual(["p_trashed"]);
  });

  it("hides nothing for a trashed page in another workspace, or under a live page whose own parent is trashed elsewhere", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_x", workspace_id: "w_2", trashed_at: "2026-12-08T00:00:00Z" });
    addPage(rows, { id: "p_a", parent_id: "p_x", sort_key: "a" });
    addPage(rows, { id: "p_b", parent_id: "p_a", sort_key: "b" });
    // A page's parent in another workspace is bad data; the sidebar still shows it rather than losing it.
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_a", "p_b"]);
  });

  it("doesn't list a workspace without the user's own membership, or with a role it doesn't know", async () => {
    const rows = sqliteRows();
    rows.put("workspace", { id: "w_1", name: "Studio", links_enabled: 1 });
    rows.put("workspace", { id: "w_2", name: "Lab", links_enabled: 1 });
    member(rows, "w_1", "u_2", "owner");
    member(rows, "w_2", "u_1", "superuser");
    expect(await rows.workspaces("u_1")).toEqual([]);
  });

  it("lists nobody from another workspace, and leaves out a membership with a role it doesn't know", async () => {
    const rows = sqliteRows();
    member(rows, "w_2", "u_x", "owner", "Elsewhere");
    member(rows, "w_1", "u_y", "superuser", "Odd");
    member(rows, "w_1", "u_z", "member", "Kept");
    expect((await rows.members("w_1")).map((m) => m.userId)).toEqual(["u_z"]);
  });

  it("names nobody from another workspace, and leaves out a person whose name hasn't arrived", async () => {
    const rows = sqliteRows();
    member(rows, "w_2", "u_3", "member", "Elsewhere");
    member(rows, "w_1", "u_4", "member");
    rows.put("legacy_member", { id: "m_x", workspace_id: "w_2", name: "Other" });
    expect(await rows.people("w_1")).toEqual([]);
  });

  it("keeps workspace pages, guests' shares, another workspace's and trashed pages out of the Private section, and a section it doesn't know out of both lists and the trash", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_w" });
    addGuestPage(rows, { id: "g", page_id: "p_g" });
    addPage(rows, { id: "p_far", scope: "private", workspace_id: "w_2" });
    addPage(rows, { id: "p_binned", scope: "private", trashed_at: "2026-12-08T00:00:00Z" });
    addPage(rows, { id: "p_team", scope: "teamspace" });
    addPage(rows, { id: "p_team_gone", scope: "teamspace", trashed_at: "2026-12-08T00:00:00Z" });
    expect(await rows.privatePages("w_1")).toEqual([]);
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_g", "p_w"].sort());
    expect((await rows.trash("w_1")).map((p) => p.id)).toEqual(["p_binned"]);
  });

  it("leaves out of the trash what is under a trashed page, through pages this device hasn't marked: the server refuses to restore it first", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_g" });
    addPage(rows, { id: "p_p", parent_id: "p_g" });
    addPage(rows, { id: "p_c", parent_id: "p_p", trashed_at: "2026-12-01T00:00:00Z" });
    addGuestPage(rows, { id: "g", page_id: "s_g", trashed_at: "2026-12-02T00:00:00Z" });
    addGuestPage(rows, { id: "g1", page_id: "s_p", parent_id: "s_g" });
    addGuestPage(rows, { id: "g2", page_id: "s_c", parent_id: "s_p", trashed_at: "2026-12-01T00:00:00Z" });
    expect((await rows.trash("w_1")).map((p) => p.id)).toEqual(["s_g", "p_c"]);
    await rows.writes.trash("p_g");
    // All that's inside it is counted, whenever it went and whether or not the server has marked it yet.
    expect((await rows.trash("w_1")).map((p) => [p.id, p.inside])).toEqual([["p_g", inside(2)], ["s_g", inside(2)]]);
    await rows.writes.restore("p_g");
    expect((await rows.trash("w_1")).map((p) => p.id)).toEqual(["s_g", "p_c"]);
  });

  it("counts what went at another time, by kind, and nothing in another workspace", async () => {
    const rows = sqliteRows();
    const at = "2026-12-07T00:00:00Z";
    addPage(rows, { id: "p_a", trashed_at: at });
    addPage(rows, { id: "p_old", parent_id: "p_a", trashed_at: "2026-12-01T00:00:00Z" });
    addPage(rows, { id: "p_deep", parent_id: "p_old", kind: "database", trashed_at: at });
    addPage(rows, { id: "r_deep", parent_id: "p_deep", kind: "row" });
    addPage(rows, { id: "p_far", parent_id: "p_a", workspace_id: "w_2", trashed_at: at });
    expect((await rows.trash("w_1")).map((p) => [p.id, p.inside])).toEqual([["p_a", inside(1, 1, 1)]]);
  });
});

describe("edge cases", () => {
  it("reads the titles of the pages asked for, trashed ones, rows and a guest's included, and none that isn't there", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_a", title: "Alpha", trashed_at: "2026-12-07T00:00:00Z" });
    addPage(rows, { id: "r_1", title: "Row “1”", kind: "row", workspace_id: "w_2" });
    addPage(rows, { id: "p_other", title: "Other" });
    addGuestPage(rows, { id: "g", page_id: "p_g", title: "Shared" });
    expect(await rows.titles(["p_a", "r_1", "p_g", "gone", "it's"])).toEqual(new Map([["p_a", "Alpha"], ["r_1", "Row “1”"], ["p_g", "Shared"]]));
    expect(await rows.titles([])).toEqual(new Map());
  });

  it("lists a member whose name hasn't arrived with an empty name, after the named ones of their role, and an empty workspace as empty", async () => {
    const rows = sqliteRows();
    expect(await rows.members("w_1")).toEqual([]);
    member(rows, "w_1", "u_b", "member");
    member(rows, "w_1", "u_a", "member");
    member(rows, "w_1", "u_n", "member", "日本語 🧪");
    expect(await rows.members("w_1")).toEqual([
      { id: "m_w_1_u_n", userId: "u_n", name: "日本語 🧪", role: "member" },
      { id: "m_w_1_u_a", userId: "u_a", name: "", role: "member" },
      { id: "m_w_1_u_b", userId: "u_b", name: "", role: "member" },
    ]);
  });

  it("hides a Private subtree under a trashed Private page until it is restored, and reads an empty Private section as empty", async () => {
    const rows = sqliteRows();
    expect(await rows.privatePages("w_1")).toEqual([]);
    addPage(rows, { id: "p_a", scope: "private", sort_key: "a" });
    addPage(rows, { id: "p_b", scope: "private", parent_id: "p_a", sort_key: "b" });
    addPage(rows, { id: "p_c", scope: "private", parent_id: "p_b", sort_key: "c" });
    addPage(rows, { id: "p_d", scope: "private", sort_key: "d" });
    await rows.writes.trash("p_b");
    expect((await rows.privatePages("w_1")).map((p) => p.id)).toEqual(["p_a", "p_d"]);
    expect((await rows.trash("w_1")).map((p) => [p.id, p.private])).toEqual([["p_b", true]]);
    await rows.writes.restore("p_b");
    expect((await rows.privatePages("w_1")).map((p) => p.id)).toEqual(["p_a", "p_b", "p_c", "p_d"]);
  });

  it("reads an empty device as empty", async () => {
    const rows = sqliteRows();
    expect(await rows.workspaces("u_1")).toEqual([]);
    expect(await rows.pages("w_1")).toEqual([]);
    expect(await rows.trash("w_1")).toEqual([]);
    expect(await rows.people("w_1")).toEqual([]);
    expect((await rows.pageIds()).size).toBe(0);
  });

  it("fills missing values rather than passing nulls on, and keeps Unicode and long titles as they are", async () => {
    const rows = sqliteRows();
    rows.put("workspace", { id: "w_1", name: null, links_enabled: 1 });
    member(rows, "w_1", "u_1", "member");
    addPage(rows, { id: "p_null", title: null, sort_key: null });
    const long = "ß🎉 ".repeat(700);
    addPage(rows, { id: "p_long", title: long, sort_key: "z" });
    expect(await rows.workspaces("u_1")).toEqual([{ id: "w_1", name: "", role: "member" }]);
    expect(await rows.pages("w_1")).toEqual([
      { id: "p_null", parentId: null, title: "", icon: null, sortKey: "", trashedAt: null },
      { id: "p_long", parentId: null, title: long, icon: null, sortKey: "z", trashedAt: null },
    ]);
  });

  it("shows a page once when it arrives both as a member's page and as a guest's share", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_1", title: "From page" });
    addGuestPage(rows, { id: "g_1", page_id: "p_1", title: "From share" });
    expect(await rows.pages("w_1")).toEqual([{ id: "p_1", parentId: null, title: "From page", icon: null, sortKey: "a", trashedAt: null }]);
    expect((await rows.pageIds()).size).toBe(1);
  });

  it("ends on a cycle of trashed pages, and hides a deep chain under one trashed page", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_1", parent_id: "p_2", trashed_at: "2026-12-08T00:00:00Z" });
    addPage(rows, { id: "p_2", parent_id: "p_1" });
    for (let i = 0; i < 300; i++) addPage(rows, { id: `p_chain_${i}`, parent_id: i === 0 ? "p_2" : `p_chain_${i - 1}`, sort_key: "c" });
    addPage(rows, { id: "p_free", sort_key: "z" });
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_free"]);
  });

  it("orders siblings with equal sort keys by id, and a thousand pages in one read", async () => {
    const rows = sqliteRows();
    rows.batch(() => {
      for (let i = 999; i >= 0; i--) addPage(rows, { id: `p_${String(i).padStart(4, "0")}`, sort_key: "same" });
    });
    const ids = (await rows.pages("w_1")).map((p) => p.id);
    expect(ids).toHaveLength(1_000);
    expect(ids[0]).toBe("p_0000");
    expect(ids.at(-1)).toBe("p_0999");
  });

  it("keeps an M1 member's old name when their account's profile isn't on the device, or has no name", async () => {
    const rows = sqliteRows();
    member(rows, "w_1", "u_1", "owner", "Ada");
    rows.put("legacy_member", { id: "m_unseen", workspace_id: "w_1", name: "Old Una", account_id: "u_elsewhere" });
    rows.put("profile", { id: "u_blank", name: "   " });
    rows.put("legacy_member", { id: "m_blank", workspace_id: "w_1", name: "Old Bea", account_id: "u_blank" });
    expect(await rows.people("w_1")).toEqual([
      { id: "u_1", name: "Ada" },
      { id: "m_blank", name: "Old Bea", pickable: false },
      { id: "m_unseen", name: "Old Una", pickable: false },
    ]);
  });

  it("names a person who is in the workspace and also an M1 member with the same id once", async () => {
    const rows = sqliteRows();
    member(rows, "w_1", "u_1", "owner", "Ada");
    rows.put("legacy_member", { id: "u_1", workspace_id: "w_1", name: "Old Ada", account_id: null });
    expect(await rows.people("w_1")).toEqual([{ id: "u_1", name: "Ada" }]);
  });
});

/** The share dialog's read (M2 PR 11b): the page's shares and its ancestors', nearest first. */
const share = (rows: FakeRows, page: string, user: string, level: string) => rows.put("page_share", { id: `${user}:${page}`, page_id: page, user_id: user, level });
const tree = (rows: FakeRows) => {
  addPage(rows, { id: "p_top", title: "Top" });
  addPage(rows, { id: "p_mid", parent_id: "p_top", title: "Mid" });
  addPage(rows, { id: "p_leaf", parent_id: "p_mid", title: "Leaf" });
};

describe("positive, shares", () => {
  it("gives the page's own shares first, then each ancestor's, with the person's name and role and the page they're on", async () => {
    const rows = sqliteRows();
    tree(rows);
    member(rows, "w_1", "u_g1", "guest", "Gus");
    member(rows, "w_1", "u_g2", "guest", "Ann");
    share(rows, "p_top", "u_g1", "view");
    share(rows, "p_leaf", "u_g1", "edit");
    share(rows, "p_leaf", "u_g2", "view");
    share(rows, "p_mid", "u_g2", "edit");
    expect(await rows.shares("p_leaf")).toEqual([
      { id: "u_g2:p_leaf", userId: "u_g2", name: "Ann", role: "guest", level: "view", fromId: "p_leaf", fromTitle: "Leaf", depth: 0 },
      { id: "u_g1:p_leaf", userId: "u_g1", name: "Gus", role: "guest", level: "edit", fromId: "p_leaf", fromTitle: "Leaf", depth: 0 },
      { id: "u_g2:p_mid", userId: "u_g2", name: "Ann", role: "guest", level: "edit", fromId: "p_mid", fromTitle: "Mid", depth: 1 },
      { id: "u_g1:p_top", userId: "u_g1", name: "Gus", role: "guest", level: "view", fromId: "p_top", fromTitle: "Top", depth: 2 },
    ]);
  });

  it("gives a top-level page only its own shares, and none from the pages below it", async () => {
    const rows = sqliteRows();
    tree(rows);
    member(rows, "w_1", "u_g1", "guest", "Gus");
    share(rows, "p_leaf", "u_g1", "edit");
    expect(await rows.shares("p_top")).toEqual([]);
    share(rows, "p_top", "u_g1", "view");
    expect((await rows.shares("p_top")).map((s) => s.id)).toEqual(["u_g1:p_top"]);
  });
});

describe("negative, shares", () => {
  it("leaves out a share with a level the app doesn't know, and a sibling's or another page's shares", async () => {
    const rows = sqliteRows();
    tree(rows);
    addPage(rows, { id: "p_sib", parent_id: "p_top", title: "Sibling" });
    member(rows, "w_1", "u_g1", "guest", "Gus");
    share(rows, "p_leaf", "u_g1", "admin");
    share(rows, "p_sib", "u_g1", "edit");
    expect(await rows.shares("p_leaf")).toEqual([]);
    expect(await rows.shares("p_missing")).toEqual([]);
  });

  it("reads a share at the comment level as it is", async () => {
    const rows = sqliteRows();
    tree(rows);
    member(rows, "w_1", "u_g1", "guest", "Gus");
    share(rows, "p_leaf", "u_g1", "comment");
    expect((await rows.shares("p_leaf")).map((s) => s.level)).toEqual(["comment"]);
  });

  it("gives the role only from this workspace's membership, and null for a person outside it or with a role it doesn't know", async () => {
    const rows = sqliteRows();
    tree(rows);
    member(rows, "w_2", "u_x", "guest", "Elsewhere");
    member(rows, "w_1", "u_y", "superuser", "Odd");
    share(rows, "p_leaf", "u_x", "view");
    share(rows, "p_leaf", "u_y", "view");
    expect((await rows.shares("p_leaf")).map((s) => [s.userId, s.role])).toEqual([
      ["u_x", null],
      ["u_y", null],
    ]);
  });
});

describe("edge cases, shares", () => {
  it("gives a person whose name hasn't arrived an empty name, after the named ones, and an untitled page an empty title", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_top", title: null });
    addPage(rows, { id: "p_leaf", parent_id: "p_top", title: "Leaf" });
    member(rows, "w_1", "u_b", "guest");
    member(rows, "w_1", "u_a", "guest");
    member(rows, "w_1", "u_n", "member", "日本語 🧪");
    share(rows, "p_leaf", "u_b", "view");
    share(rows, "p_leaf", "u_a", "view");
    share(rows, "p_leaf", "u_n", "view");
    share(rows, "p_top", "u_a", "edit");
    expect((await rows.shares("p_leaf")).map((s) => [s.userId, s.name, s.role, s.fromTitle])).toEqual([
      ["u_n", "日本語 🧪", "member", "Leaf"],
      ["u_a", "", "guest", "Leaf"],
      ["u_b", "", "guest", "Leaf"],
      ["u_a", "", "guest", ""],
    ]);
  });

  it("stops at a cycle in the parents rather than looping, and reads shares through a trashed ancestor", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_a", parent_id: "p_b", title: "A" });
    addPage(rows, { id: "p_b", parent_id: "p_a", title: "B", trashed_at: "2026-12-08T00:00:00Z" });
    member(rows, "w_1", "u_g", "guest", "Gus");
    share(rows, "p_b", "u_g", "view");
    expect((await rows.shares("p_a")).map((s) => [s.fromId, s.depth])).toEqual([["p_b", 1]]);
  });

  it("reads a page a thousand levels deep, and stops climbing past that", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "d_0", title: "Root" });
    for (let i = 1; i <= 1002; i++) addPage(rows, { id: `d_${i}`, parent_id: `d_${i - 1}` });
    member(rows, "w_1", "u_g", "guest", "Gus");
    share(rows, "d_0", "u_g", "view");
    share(rows, "d_1", "u_g", "edit");
    expect((await rows.shares("d_1001")).map((s) => [s.fromId, s.depth])).toEqual([["d_1", 1000]]);
    expect((await rows.shares("d_1000")).map((s) => [s.fromId, s.depth])).toEqual([
      ["d_1", 999],
      ["d_0", 1000],
    ]);
  });
});

/** Sections and subtrees for moves (M2 PR 11c). */
describe("positive, moves", () => {
  it("puts a page in its top page's section, so the pages under one just moved into Private go with it before the server's rows", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_top", scope: "private" });
    addPage(rows, { id: "p_kid", parent_id: "p_top", scope: "workspace" });
    addPage(rows, { id: "p_grand", parent_id: "p_kid", scope: "workspace" });
    addPage(rows, { id: "p_w" });
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_w"]);
    expect((await rows.privatePages("w_1")).map((p) => p.id).sort()).toEqual(["p_grand", "p_kid", "p_top"]);
    // And back out again.
    rows.put("page", { id: "p_top", workspace_id: "w_1", parent_id: null, scope: "workspace", title: "T", icon: null, sort_key: "a", trashed_at: null, created_by: "u_1" });
    expect((await rows.privatePages("w_1")).map((p) => p.id)).toEqual([]);
  });

  it("gives a page and every page under it, with who made each and how many shares each has", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_a" });
    addPage(rows, { id: "p_b", parent_id: "p_a" });
    addPage(rows, { id: "p_c", parent_id: "p_b" });
    addPage(rows, { id: "p_other" });
    rows.put("page", { id: "p_new", workspace_id: "w_1", parent_id: "p_a", scope: "workspace", title: "", icon: null, sort_key: "b", trashed_at: null, created_by: null });
    share(rows, "p_b", "u_g", "view");
    share(rows, "p_b", "u_n", "edit");
    share(rows, "p_other", "u_g", "view");
    expect(await rows.subtree("p_a")).toEqual([
      { id: "p_a", createdBy: "u_1", shares: 0 },
      { id: "p_b", createdBy: "u_1", shares: 2 },
      { id: "p_c", createdBy: "u_1", shares: 0 },
      { id: "p_new", createdBy: null, shares: 0 },
    ]);
  });
});

describe("negative, moves", () => {
  it("gives nothing for a page the device doesn't hold, and keeps another workspace's pages out of both sections", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_x", workspace_id: "w_2", scope: "private" });
    addPage(rows, { id: "p_y", workspace_id: "w_2", parent_id: "p_x" });
    expect(await rows.subtree("p_missing")).toEqual([]);
    expect(await rows.pages("w_1")).toEqual([]);
    expect(await rows.privatePages("w_1")).toEqual([]);
    expect((await rows.privatePages("w_2")).map((p) => p.id).sort()).toEqual(["p_x", "p_y"]);
  });
});

describe("edge cases, moves", () => {
  it("keeps each page's own section where its parents loop or its parent isn't on the device", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_x", parent_id: "p_y", scope: "private" });
    addPage(rows, { id: "p_y", parent_id: "p_x", scope: "workspace" });
    addPage(rows, { id: "p_orphan", parent_id: "p_far", scope: "private" });
    addPage(rows, { id: "p_under", parent_id: "p_orphan" });
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_y"]);
    expect((await rows.privatePages("w_1")).map((p) => p.id).sort()).toEqual(["p_orphan", "p_under", "p_x"]);
  });

  it("gives a page with nothing under it alone, and stops at a loop rather than repeating pages", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_solo" });
    addPage(rows, { id: "p_x", parent_id: "p_y" });
    addPage(rows, { id: "p_y", parent_id: "p_x" });
    expect(await rows.subtree("p_solo")).toEqual([{ id: "p_solo", createdBy: "u_1", shares: 0 }]);
    expect((await rows.subtree("p_x")).map((r) => r.id)).toEqual(["p_x", "p_y"]);
  });
});

/** A guest's own pages (M2 PR 11d): what they may edit, what a trash hides, and what moves with a page. */
describe("positive, guests", () => {
  it("lists the pages a guest may edit in a workspace: their own rows at the edit level", async () => {
    const rows = sqliteRows();
    addGuestPage(rows, { id: "u_g:p_e", page_id: "p_e", level: "edit" });
    addGuestPage(rows, { id: "u_g:p_v", page_id: "p_v", level: "view" });
    addGuestPage(rows, { id: "u_g:p_t", page_id: "p_t", level: "edit", trashed_at: "2026-12-01T00:00:00Z" });
    addGuestPage(rows, { id: "u_g:p_o", page_id: "p_o", level: "edit", workspace_id: "w_2" });
    // A trashed page is still theirs to restore; another workspace's isn't this one's.
    expect(await rows.editable("w_1")).toEqual(new Set(["p_e", "p_t"]));
    expect(await rows.editable("w_2")).toEqual(new Set(["p_o"]));
  });

  it("lists the pages a guest may comment on: their own rows at the comment or edit level (M5 PR 1)", async () => {
    const rows = sqliteRows();
    addGuestPage(rows, { id: "u_g:p_e", page_id: "p_e", level: "edit" });
    addGuestPage(rows, { id: "u_g:p_c", page_id: "p_c", level: "comment" });
    addGuestPage(rows, { id: "u_g:p_v", page_id: "p_v", level: "view" });
    addGuestPage(rows, { id: "u_g:p_o", page_id: "p_o", level: "comment", workspace_id: "w_2" });
    expect(await rows.commentable("w_1")).toEqual(new Set(["p_e", "p_c"]));
    expect(await rows.editable("w_1")).toEqual(new Set(["p_e"]));
    expect(await rows.commentable("w_2")).toEqual(new Set(["p_o"]));
  });

  it("leaves out every page under a guest's trashed page before the server's trash of them arrives, and brings them back on restore", async () => {
    const rows = sqliteRows();
    addGuestPage(rows, { id: "u_g:p_s", page_id: "p_s", sort_key: "a" });
    addGuestPage(rows, { id: "u_g:p_a", page_id: "p_a", parent_id: "p_s", sort_key: "b" });
    addGuestPage(rows, { id: "u_g:p_b", page_id: "p_b", parent_id: "p_a", sort_key: "c" });
    addGuestPage(rows, { id: "u_g:p_o", page_id: "p_o", sort_key: "d" });
    await rows.writes.trash("p_a");
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_s", "p_o"]);
    expect((await rows.trash("w_1")).map((p) => p.id)).toEqual(["p_a"]);
    await rows.writes.restore("p_a");
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_s", "p_a", "p_b", "p_o"]);
  });

  it("gives a guest's page and every page under it, with no creator or shares on the device", async () => {
    const rows = sqliteRows();
    addGuestPage(rows, { id: "u_g:p_s", page_id: "p_s" });
    addGuestPage(rows, { id: "u_g:p_a", page_id: "p_a", parent_id: "p_s" });
    addGuestPage(rows, { id: "u_g:p_b", page_id: "p_b", parent_id: "p_a" });
    addGuestPage(rows, { id: "u_g:p_o", page_id: "p_o" });
    expect(await rows.subtree("p_s")).toEqual([
      { id: "p_a", createdBy: null, shares: 0 },
      { id: "p_b", createdBy: null, shares: 0 },
      { id: "p_s", createdBy: null, shares: 0 },
    ]);
  });
});

describe("negative, guests", () => {
  it("lists no pages a member may edit by guest rows, and none at all for a workspace with none", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_m" });
    // A guest row left for a page the device also holds as a page row (a role changed to member) isn't a guest's page.
    addGuestPage(rows, { id: "u_g:p_m", page_id: "p_m", level: "edit" });
    expect(await rows.editable("w_1")).toEqual(new Set());
    expect(await rows.editable("w_none")).toEqual(new Set());
    expect(await rows.subtree("p_m")).toEqual([{ id: "p_m", createdBy: "u_1", shares: 0 }]);
  });

  it("keeps a guest's trash from hiding a page row's subpages, or another workspace's pages", async () => {
    const rows = sqliteRows();
    addPage(rows, { id: "p_m", sort_key: "a" });
    addGuestPage(rows, { id: "u_g:p_t", page_id: "p_t", trashed_at: "2026-12-01T00:00:00Z" });
    addGuestPage(rows, { id: "u_g:p_u", page_id: "p_u", parent_id: "p_t", workspace_id: "w_2" });
    addPage(rows, { id: "p_under", parent_id: "p_m", sort_key: "b" });
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_m", "p_under"]);
    expect((await rows.pages("w_2")).map((p) => p.id)).toEqual(["p_u"]);
  });
});

describe("edge cases, guests", () => {
  it("ends a guest's trash and subtree where their rows' parents loop", async () => {
    const rows = sqliteRows();
    addGuestPage(rows, { id: "u_g:p_1", page_id: "p_1", parent_id: "p_2", trashed_at: "2026-12-01T00:00:00Z" });
    addGuestPage(rows, { id: "u_g:p_2", page_id: "p_2", parent_id: "p_1" });
    addGuestPage(rows, { id: "u_g:p_x", page_id: "p_x" });
    expect((await rows.pages("w_1")).map((p) => p.id)).toEqual(["p_x"]);
    expect((await rows.subtree("p_1")).map((r) => r.id)).toEqual(["p_1", "p_2"]);
  });

  it("reads a workspace whose guest has only view rows as nothing to edit, and an empty device the same", async () => {
    const rows = sqliteRows();
    expect(await rows.editable("w_1")).toEqual(new Set());
    addGuestPage(rows, { id: "u_g:p_v", page_id: "p_v" });
    expect(await rows.editable("w_1")).toEqual(new Set());
    expect(await rows.subtree("p_none")).toEqual([]);
  });
});

import { MAX_PAGES_PER_GUEST, oracleGuestRows, sortRows, type GuestRow } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createPage, PageNotFound, restorePage, trashPage, updatePage } from "../pages.ts";
import { applyUpload } from "./apply.ts";
import { Refusal } from "./changes.ts";
import { refreshGuestRows } from "./guests.ts";
import { parseUpload } from "./parse.ts";
import { guestRowsOf, loadWorld } from "./store.ts";

/**
 * M1's REST page writes keep the guest table current (M2 PR 8b): after each, a guest's rows equal the from-scratch
 * oracle, as after an upload. The routes' sessions are app.test.ts's; these call the writes directly.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const client = pool as unknown as pg.ClientBase;

async function world(): Promise<{ ws: string; owner: string; guest: string; shared: string }> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  const [owner, guest] = [id("u"), id("u")];
  for (const [user, role] of [
    [owner, "owner"],
    [guest, "guest"],
  ]) {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  }
  const shared = (await createPage(pool, ws, { title: "Shared" }, owner)).id;
  const results = await applyUpload(
    pool,
    owner,
    parseUpload({ installId: "i", ops: [{ op: "PUT", table: "page_share", id: `${guest}:${shared}`, data: { level: "view" }, metadata: JSON.stringify({ opId: id("o"), createdAt: Date.now() }) }] }),
  );
  expect(results.results[0]!.status).toBe("applied");
  return { ws, owner, guest, shared };
}

async function rows(ws: string): Promise<{ stored: GuestRow[]; oracle: GuestRow[] }> {
  const ids = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1", [ws])).rows.map((r) => r.id);
  return { stored: sortRows(await guestRowsOf(client, ids)), oracle: oracleGuestRows(await loadWorld(client, [ws])) };
}
async function expectOracle(ws: string): Promise<GuestRow[]> {
  const { stored, oracle } = await rows(ws);
  expect(stored).toEqual(oracle);
  return stored;
}

describe("positive", () => {
  it("shows a guest a page created, renamed, trashed and restored through the REST routes under their share", async () => {
    const { ws, shared } = await world();
    const child = await createPage(pool, ws, { title: "Child", parentId: shared });
    expect((await expectOracle(ws)).map((r) => r.title)).toEqual(expect.arrayContaining(["Shared", "Child"]));
    await updatePage(pool, ws, child.id, { title: "Renamed", icon: "📄" });
    expect((await expectOracle(ws)).find((r) => r.pageId === child.id)).toMatchObject({ title: "Renamed", icon: "📄" });
    await trashPage(pool, ws, shared);
    expect((await expectOracle(ws)).every((r) => r.trashedAt !== null)).toBe(true);
    await restorePage(pool, ws, shared);
    expect((await expectOracle(ws)).every((r) => r.trashedAt === null)).toBe(true);
  });
});

describe("negative", () => {
  it("refuses a REST create that would show a guest too many pages, and leaves nothing behind", async () => {
    const { ws, guest, shared } = await world();
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) SELECT $1 || '_' || i, $2, $1, 'a' FROM generate_series(1, $3) AS i", [shared, ws, MAX_PAGES_PER_GUEST - 1]);
    await refreshGuestRows(client, ws, (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1", [shared])).rows.map((r) => r.id));
    const count = async () => (await pool.query("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [ws])).rows[0].n;
    const before = await count();
    await expect(createPage(pool, ws, { title: "one too many", parentId: shared })).rejects.toThrow(Refusal);
    expect(await count()).toBe(before);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_page WHERE user_id = $1", [guest])).rows[0].n).toBe(MAX_PAGES_PER_GUEST);
  }, 60_000);

  it("changes no guest row when the REST write itself is refused", async () => {
    const { ws } = await world();
    const before = await rows(ws);
    await expect(updatePage(pool, ws, "missing", { title: "x" })).rejects.toThrow(PageNotFound);
    await expect(createPage(pool, ws, { parentId: "missing" })).rejects.toThrow(PageNotFound);
    expect(await rows(ws)).toEqual(before);
  });
});

describe("edge cases", () => {
  it("writes no guest rows in a workspace with no shares, and refreshes nothing for no pages or deleted ones", async () => {
    const ws = id("w");
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
    const page = await createPage(pool, ws, { title: "alone" });
    await trashPage(pool, ws, page.id);
    expect((await rows(ws)).stored).toEqual([]);
    await refreshGuestRows(client, ws, []);
    await refreshGuestRows(client, ws, ["never_existed"]);
    expect((await rows(ws)).stored).toEqual([]);
  });

  it("moves a guest's row to the top when a restore lifts a page out of a trashed parent", async () => {
    const { ws, owner, guest } = await world();
    const parent = await createPage(pool, ws, { title: "Parent" }, owner);
    const child = await createPage(pool, ws, { title: "Child", parentId: parent.id }, owner);
    await applyUpload(
      pool,
      owner,
      parseUpload({ installId: "i", ops: [{ op: "PUT", table: "page_share", id: `${guest}:${child.id}`, data: { level: "edit" }, metadata: JSON.stringify({ opId: id("o"), createdAt: Date.now() }) }] }),
    );
    await trashPage(pool, ws, child.id);
    await trashPage(pool, ws, parent.id);
    await restorePage(pool, ws, child.id);
    expect((await expectOracle(ws)).find((r) => r.pageId === child.id)).toMatchObject({ parentId: null, trashedAt: null, level: "edit" });
  });
});

import { MAX_PAGES_PER_GUEST, MAX_RELATIONS_PER_GUEST, oracleGuestRows, sortRows, type GuestRow } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload } from "./apply.ts";
import { Refusal } from "./changes.ts";
import { refreshGuestRows } from "./guests.ts";
import { parseUpload } from "./parse.ts";
import { guestRowsOf, loadWorld } from "./store.ts";

/**
 * `refreshGuestRows` keeps the guest table current after a write that didn't come through the upload endpoint, such
 * as a guest joining through an invite (accounts.ts): after each, a guest's rows equal the from-scratch oracle, as
 * after an upload. These change pages with SQL in a transaction, then refresh, as such a caller would.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const client = pool as unknown as pg.ClientBase;

/** Runs `sql` and refreshes `pageIds`' guest rows in one transaction, rolled back if either fails. */
async function write(ws: string, sql: string, params: unknown[], pageIds: readonly string[]): Promise<void> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query(sql, params);
    await refreshGuestRows(tx, ws, pageIds);
    await tx.query("COMMIT");
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}
const newPage = (ws: string, page: string, parent: string | null = null, title = page) =>
  write(ws, "INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key) VALUES ($1, $2, $3, $4, 'a')", [page, ws, parent, title], [page]);
const share = async (owner: string, guest: string, page: string, level: "view" | "edit" = "view") => {
  const results = await applyUpload(
    pool,
    owner,
    parseUpload({ installId: "i", ops: [{ op: "PUT", table: "page_share", id: `${guest}:${page}`, data: { level }, metadata: JSON.stringify({ opId: id("o"), createdAt: Date.now() }) }] }),
  );
  expect(results.results[0]!.status).toBe("applied");
};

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
  const shared = id("p");
  await newPage(ws, shared, null, "Shared");
  await share(owner, guest, shared);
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
  it("shows a guest a page made, renamed, trashed and restored under their share", async () => {
    const { ws, shared } = await world();
    const child = id("p");
    await newPage(ws, child, shared, "Child");
    expect((await expectOracle(ws)).map((r) => r.title)).toEqual(expect.arrayContaining(["Shared", "Child"]));
    await write(ws, "UPDATE app.page SET title = 'Renamed', icon = '📄' WHERE id = $1", [child], [child]);
    expect((await expectOracle(ws)).find((r) => r.pageId === child)).toMatchObject({ title: "Renamed", icon: "📄" });
    await write(ws, "UPDATE app.page SET trashed_at = now() WHERE id = ANY($1)", [[shared, child]], [shared, child]);
    expect((await expectOracle(ws)).every((r) => r.trashedAt !== null)).toBe(true);
    await write(ws, "UPDATE app.page SET trashed_at = NULL WHERE id = ANY($1)", [[shared, child]], [shared, child]);
    expect((await expectOracle(ws)).every((r) => r.trashedAt === null)).toBe(true);
  });

  it("takes a page out of a guest's rows when it moves out from under their share", async () => {
    const { ws, shared } = await world();
    const child = id("p");
    await newPage(ws, child, shared, "Leaving");
    expect((await expectOracle(ws)).some((r) => r.pageId === child)).toBe(true);
    await write(ws, "UPDATE app.page SET parent_id = NULL WHERE id = $1", [child], [child]);
    expect((await expectOracle(ws)).some((r) => r.pageId === child)).toBe(false);
  });
});

describe("negative", () => {
  it("refuses a change that would show a guest too many pages, and the caller's transaction leaves nothing behind", async () => {
    const { ws, guest, shared } = await world();
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) SELECT $1 || '_' || i, $2, $1, 'a' FROM generate_series(1, $3) AS i", [shared, ws, MAX_PAGES_PER_GUEST - 1]);
    await refreshGuestRows(client, ws, (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1", [shared])).rows.map((r) => r.id));
    const count = async () => (await pool.query("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [ws])).rows[0].n;
    const before = await count();
    await expect(newPage(ws, id("p"), shared, "one too many")).rejects.toThrow(Refusal);
    expect(await count()).toBe(before);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_page WHERE user_id = $1", [guest])).rows[0].n).toBe(MAX_PAGES_PER_GUEST);
  }, 60_000);

  it("refuses a change that would give a guest too many relations, but not exactly the most, and leaves nothing behind", async () => {
    const { ws, guest, shared } = await world();
    const [full, one] = [id("db"), id("db")];
    await pool.query("INSERT INTO app.page (id, workspace_id, kind, title, sort_key) VALUES ($1, $3, 'database', 'Full', 'a'), ($2, $3, 'database', 'One', 'a')", [full, one, ws]);
    for (const [database, count] of [[full, MAX_RELATIONS_PER_GUEST], [one, 1]] as const) {
      await pool.query(
        `INSERT INTO app.database_property (id, database_id, workspace_id, position, property)
         SELECT x.id, $1, $2, 'a', jsonb_build_object('id', x.id, 'name', 'R' || g, 'type', 'relation', 'targetDatabaseId', $1::text) FROM generate_series(1, $3::int) g, LATERAL (SELECT rpad('p_' || $1 || '_' || g, 22, '_') AS id) x`,
        [database, ws, count],
      );
    }
    const relations = async () => (await pool.query("SELECT count(*)::int AS n FROM app.guest_relation WHERE user_id = $1", [guest])).rows[0].n;
    const under = (page: string) => write(ws, "UPDATE app.page SET parent_id = $2 WHERE id = $1", [page, shared], [page]);
    await under(full);
    expect(await relations()).toBe(MAX_RELATIONS_PER_GUEST);
    await expect(under(one)).rejects.toThrow(`a guest would see ${MAX_RELATIONS_PER_GUEST + 1} relations between databases, deleted ones included; at most ${MAX_RELATIONS_PER_GUEST}`);
    expect(await relations()).toBe(MAX_RELATIONS_PER_GUEST);
    expect((await pool.query("SELECT parent_id FROM app.page WHERE id = $1", [one])).rows).toEqual([{ parent_id: null }]);
    expect((await expectOracle(ws)).map((r) => r.pageId).sort()).toEqual([full, shared].sort());
  });

  it("changes no guest row when the write itself fails", async () => {
    const { ws, shared } = await world();
    const before = await rows(ws);
    await expect(write(ws, "INSERT INTO app.page (id, workspace_id, parent_id, sort_key) VALUES ($1, $2, 'missing', 'a')", [id("p"), ws], [shared])).rejects.toThrow();
    await expect(write(ws, "UPDATE app.page SET title = $1 WHERE id = $2", ["x".repeat(3), "missing"], ["missing"])).resolves.toBeUndefined();
    expect(await rows(ws)).toEqual(before);
  });
});

describe("edge cases", () => {
  it("keeps every guest's row of a page when one change to it is refused and another in the same upload isn't", async () => {
    const { ws, owner, guest, shared } = await world();
    const child = id("p");
    await newPage(ws, child, shared, "Child");
    await write(ws, "UPDATE app.page SET trashed_at = now() WHERE id = ANY($1)", [[shared, child]], [shared, child]);
    expect(await expectOracle(ws)).toHaveLength(2);
    const other = id("p");
    await newPage(ws, other);
    const op = (page: string, data: object) => ({ op: "PATCH" as const, table: "page", id: page, data, metadata: JSON.stringify({ opId: id("o"), createdAt: Date.now() }) });
    // Out of the trash reads the page's guest rows; under its own child is then refused.
    const { results } = await applyUpload(pool, owner, parseUpload({ installId: "i", ops: [op(shared, { trashed_at: null, parent_id: child }), op(other, { title: "Renamed" })] }));
    expect(results.map((r) => r.status)).toEqual(["rejected:cycle", "applied"]);
    const kept = await expectOracle(ws);
    expect(kept.map((r) => [r.userId, r.title]).sort()).toEqual([[guest, "Child"], [guest, "Shared"]]);
    // Nor does it take them for read: a later change to one of those pages still finds the rows it has to take away.
    const ended = await applyUpload(pool, owner, parseUpload({ installId: "i", ops: [op(shared, { trashed_at: null, parent_id: child }), { op: "DELETE", table: "page_share", id: `${guest}:${shared}`, metadata: JSON.stringify({ opId: id("o"), createdAt: Date.now() }) }] }));
    expect(ended.results.map((r) => r.status)).toEqual(["rejected:cycle", "applied"]);
    expect(await expectOracle(ws)).toEqual([]);
  });

  it("writes no guest rows in a workspace with no shares, and refreshes nothing for no pages or deleted ones", async () => {
    const ws = id("w");
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
    const page = id("p");
    await newPage(ws, page, null, "alone");
    await write(ws, "UPDATE app.page SET trashed_at = now() WHERE id = $1", [page], [page]);
    expect((await rows(ws)).stored).toEqual([]);
    await refreshGuestRows(client, ws, []);
    await refreshGuestRows(client, ws, ["never_existed"]);
    expect((await rows(ws)).stored).toEqual([]);
  });

  it("moves a guest's row to the top when its page leaves a trashed parent", async () => {
    const { ws, owner, guest } = await world();
    const [parent, child] = [id("p"), id("p")];
    await newPage(ws, parent, null, "Parent");
    await newPage(ws, child, parent, "Child");
    await share(owner, guest, child, "edit");
    await write(ws, "UPDATE app.page SET trashed_at = now() WHERE id = ANY($1)", [[parent, child]], [parent, child]);
    await write(ws, "UPDATE app.page SET trashed_at = NULL, parent_id = NULL WHERE id = $1", [child], [child]);
    expect((await expectOracle(ws)).find((r) => r.pageId === child)).toMatchObject({ parentId: null, trashedAt: null, level: "edit" });
  });

  it("refreshes the pages that exist among ids that don't", async () => {
    const { ws, shared } = await world();
    const child = id("p");
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key) VALUES ($1, $2, $3, 'Late', 'a')", [child, ws, shared]);
    expect((await rows(ws)).stored.some((r) => r.pageId === child)).toBe(false);
    await refreshGuestRows(client, ws, ["missing_1", child, "missing_2"]);
    expect((await expectOracle(ws)).some((r) => r.pageId === child)).toBe(true);
  });

  it("refreshes the same page twice, and a deleted page's rows go with it", async () => {
    const { ws, guest, shared } = await world();
    await refreshGuestRows(client, ws, [shared, shared]);
    expect(await expectOracle(ws)).toHaveLength(1);
    await write(ws, "DELETE FROM app.page WHERE id = $1", [shared], [shared]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_page WHERE user_id = $1", [guest])).rows[0].n).toBe(0);
  });
});

import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { PRIVATE_KEEP_DAYS, purgeRemovedPrivate } from "./private.ts";
import { lockWorkspaces } from "./upload/store.ts";

/**
 * Decision 6: a removed member's Private pages are kept, unseen, for 30 days, then deleted with their bodies (M2 PR 8c).
 * Pages are seeded straight into the tables; the upload tests cover how Private pages are made.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;

async function workspace(): Promise<string> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  return ws;
}
async function person(ws: string, removedDaysAgo: number | null = null): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true) ON CONFLICT DO NOTHING`, [user]);
  await join(ws, user, removedDaysAgo);
  return user;
}
async function join(ws: string, user: string, removedDaysAgo: number | null = null): Promise<void> {
  await pool.query(
    `INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, 'member', CASE WHEN $3::float8 IS NULL THEN NULL ELSE now() - make_interval(secs => $3::float8 * 86400) END)`,
    [ws, user, removedDaysAgo],
  );
}
/** A Private tree of two pages for `owner`, with a body on the child; answers the ids. */
async function privateTree(ws: string, owner: string): Promise<string[]> {
  const [root, child] = [id("p"), id("p")];
  await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, scope, owner_id, created_by) VALUES ($1, $3, NULL, 'a', 'private', $4, $4), ($2, $3, $1, 'a', 'private', $4, $4)", [
    root,
    child,
    ws,
    owner,
  ]);
  await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, '\\x00')", [child]);
  return [root, child];
}
async function workspacePage(ws: string, creator: string): Promise<string> {
  const page = id("p");
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, created_by) VALUES ($1, $2, 'a', $3)", [page, ws, creator]);
  return page;
}
const exists = async (ids: readonly string[]) => (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE id = ANY($1) ORDER BY id", [ids])).rows.map((r) => r.id);

describe("positive", () => {
  it(`deletes the Private pages of a member removed over ${PRIVATE_KEEP_DAYS} days ago, with their bodies, and nothing else`, async () => {
    const ws = await workspace();
    const gone = await person(ws, PRIVATE_KEEP_DAYS + 1);
    const stays = await person(ws);
    const theirs = await privateTree(ws, gone);
    const shared = await workspacePage(ws, gone);
    const others = await privateTree(ws, stays);
    expect(await purgeRemovedPrivate(pool)).toBeGreaterThanOrEqual(2);
    expect(await exists(theirs)).toEqual([]);
    expect((await pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [theirs[1]])).rowCount).toBe(0);
    // Their workspace pages belong to the workspace, and another member's Private pages are theirs.
    expect(await exists([shared, ...others])).toEqual([shared, ...others].sort());
    // The membership row stays, so the person can still be invited back; they come back to no Private pages.
    expect((await pool.query("SELECT 1 FROM app.workspace_member WHERE user_id = $1", [gone])).rowCount).toBe(1);
  });
});

describe("negative", () => {
  it("keeps the Private pages of a member removed under 30 days ago, of current members, and of one invited back", async () => {
    const ws = await workspace();
    const recent = await person(ws, PRIVATE_KEEP_DAYS - 1);
    const current = await person(ws);
    const back = await person(ws, PRIVATE_KEEP_DAYS + 5);
    await pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE user_id = $1", [back]);
    const pages = [...(await privateTree(ws, recent)), ...(await privateTree(ws, current)), ...(await privateTree(ws, back))];
    await purgeRemovedPrivate(pool);
    expect(await exists(pages)).toEqual([...pages].sort());
  });

  it("deletes only in the workspace the person was removed from, not where they are still a member", async () => {
    const [left, stayed] = [await workspace(), await workspace()];
    const user = await person(left, PRIVATE_KEEP_DAYS + 1);
    await join(stayed, user);
    const there = await privateTree(left, user);
    const here = await privateTree(stayed, user);
    await purgeRemovedPrivate(pool);
    expect(await exists([...there, ...here])).toEqual([...here].sort());
  });
});

describe("edge cases", () => {
  it("counts from the removal's moment, minutes either side of 30 days, and keeps for a shorter time when asked", async () => {
    const ws = await workspace();
    const justIn = await person(ws, PRIVATE_KEEP_DAYS - 0.01);
    const justOut = await person(ws, PRIVATE_KEEP_DAYS + 0.01);
    const [kept, deleted] = [await privateTree(ws, justIn), await privateTree(ws, justOut)];
    await purgeRemovedPrivate(pool);
    expect(await exists([...kept, ...deleted])).toEqual([...kept].sort());
    // Other tests' members removed under 30 days ago are due too, in this shared database.
    expect(await purgeRemovedPrivate(pool, { days: 1 })).toBeGreaterThanOrEqual(2);
    expect(await exists(kept)).toEqual([]);
  });

  it("does nothing, and says so, when nothing is due, and on a second run", async () => {
    const ws = await workspace();
    await privateTree(ws, await person(ws, PRIVATE_KEEP_DAYS + 1));
    expect(await purgeRemovedPrivate(pool)).toBeGreaterThan(0);
    expect(await purgeRemovedPrivate(pool)).toBe(0);
  });

  it("waits for the workspace's access lock, so a re-invite at that moment keeps the pages", async () => {
    const ws = await workspace();
    const user = await person(ws, PRIVATE_KEEP_DAYS + 1);
    const pages = await privateTree(ws, user);
    // A redemption holds the lock, re-adds the member, and commits after the purge has started.
    const redeeming = await pool.connect();
    await redeeming.query("BEGIN");
    await lockWorkspaces(redeeming, [ws]);
    await redeeming.query("UPDATE app.workspace_member SET removed_at = NULL WHERE user_id = $1 AND workspace_id = $2", [user, ws]);
    let done = false;
    const purge = purgeRemovedPrivate(pool).then((count) => ((done = true), count));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(done).toBe(false);
    await redeeming.query("COMMIT");
    redeeming.release();
    await purge;
    expect(await exists(pages)).toEqual([...pages].sort());
  });
});

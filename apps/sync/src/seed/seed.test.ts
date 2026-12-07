import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, describe, expect, it } from "vitest";
import { memberAccess } from "../access.ts";
import { PageSocket } from "../client.ts";
import { bodyText, memberRow, storedText, token, until } from "../harness.ts";
import { startPageServer } from "../server.ts";
import { DEMO_PAGES, seedBody, seedWorkspace, type SeedPage } from "./seed.ts";

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());
let n = 0;
async function workspace(): Promise<string> {
  const id = `w_seed_${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Demo')", [id]);
  return id;
}
const seed = (workspaceId: string, extra: Partial<Parameters<typeof seedWorkspace>[0]> = {}) => seedWorkspace({ pool, workspaceId, ...extra });
const pageCount = async (ws: string) => (await pool.query("SELECT 1 FROM app.page WHERE workspace_id = $1", [ws])).rowCount;
const count = (list: SeedPage[]): number => list.reduce((sum, page) => sum + 1 + count(page.children ?? []), 0);

describe("positive", () => {
  it("writes every demo page and its body, nested and in order", async () => {
    const ws = await workspace();
    const ids = await seed(ws);
    expect(ids).toHaveLength(count(DEMO_PAGES));
    const rows = (await pool.query<{ id: string; title: string; parent_id: string | null }>("SELECT id, title, parent_id FROM app.page WHERE workspace_id = $1 ORDER BY parent_id NULLS FIRST, sort_key", [ws])).rows;
    expect(rows.filter((r) => r.parent_id === null).map((r) => r.title)).toEqual(["Welcome", "Team roadmap", "Meeting notes"]);
    expect(rows.find((r) => r.title === "Q1 goals")!.parent_id).toBe(rows.find((r) => r.title === "Team roadmap")!.id);
    for (const pageId of ids) expect(await storedText(pool, pageId)).not.toBe("");
    expect(await storedText(pool, ids[0]!)).toContain("Welcome to the workspace");
  });

  it("serves a seeded body to a member through the sync service", async () => {
    const ws = await workspace();
    const [first] = await seed(ws);
    await memberRow(pool, "u_seed_reader", "member", ws);
    const server = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: memberAccess(pool) });
    const socket = new PageSocket(server.url);
    try {
      const h = socket.open(first!, token("u_seed_reader"));
      await until(() => h.status === "open" && bodyText(h.doc).includes("Welcome to the workspace"), "the seeded body");
    } finally {
      socket.destroy();
      await server.stop();
    }
  });
});

describe("negative", () => {
  it("refuses a workspace that doesn't exist, and one that already has pages", async () => {
    await expect(seed("w_nowhere")).rejects.toThrow("no workspace w_nowhere");
    const ws = await workspace();
    await seed(ws, { pages: [{ title: "One", body: [{ type: "paragraph", attrs: { id: "b_one" } }] }] });
    await expect(seed(ws)).rejects.toThrow("already has pages");
  });

  it("refuses an invalid body, and writes nothing, not even the valid pages before it", async () => {
    const ws = await workspace();
    const twice = { type: "paragraph", attrs: { id: "b_same" } };
    const good = { title: "Good", body: [{ type: "paragraph", attrs: { id: "b_good" } }] };
    await expect(seed(ws, { pages: [good, { title: "Bad", body: [twice, twice] }] })).rejects.toThrow("duplicate block id");
    expect(await pageCount(ws)).toBe(0);
  });

  it("refuses a body the update gate would refuse", () => {
    expect(() => seedBody([{ type: "script" }])).toThrow();
  });
});

describe("edge cases", () => {
  it("seeds nothing from an empty list, and a page with an empty body", async () => {
    expect(await seed(await workspace(), { pages: [] })).toEqual([]);
    const ids = await seed(await workspace(), { pages: [{ title: "", body: [] }] });
    expect(ids).toHaveLength(1);
    // Its body is made by the sync service on first open, as for any new page.
    expect((await pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [ids[0]])).rowCount).toBe(0);
  });

  it("rolls back a seed that fails halfway through writing, so it can run again", async () => {
    const ws = await workspace();
    // A page id already taken in another workspace makes the second insert fail after the first succeeded.
    const other = await workspace();
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ($1, $2, 'a')", [`p_seed_${ws}_2`, other]);
    await expect(seed(ws, { pages: [{ title: "One", body: [] }, { title: "Two", body: [] }] })).rejects.toThrow();
    expect(await pageCount(ws)).toBe(0);
    await pool.query("DELETE FROM app.page WHERE id = $1", [`p_seed_${ws}_2`]);
    expect(await seed(ws, { pages: [{ title: "One", body: [] }, { title: "Two", body: [] }] })).toHaveLength(2);
  });
});

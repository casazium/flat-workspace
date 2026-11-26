import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workspaceAccess } from "../access.ts";
import { storedText } from "../harness.ts";
import { startPageServer, type PageServer } from "../server.ts";
import { DEMO_PAGES, seedWorkspace, type SeedPage } from "./seed.ts";

const db = await testDatabase();
const pool = db.pool;
let server: PageServer;
beforeAll(async () => {
  server = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: workspaceAccess(pool) });
});
afterAll(async () => {
  await server.stop();
  await db.drop();
});
let n = 0;
async function workspace(): Promise<string> {
  const id = `w_seed_${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Demo')", [id]);
  return id;
}
const seed = (workspaceId: string, extra: Partial<Parameters<typeof seedWorkspace>[0]> = {}) =>
  seedWorkspace({ pool, syncUrl: server.url, tokenSecret: DEV_SECRET, workspaceId, timeoutMs: 5_000, ...extra });
const count = (list: SeedPage[]): number => list.reduce((sum, page) => sum + 1 + count(page.children ?? []), 0);

describe("positive", () => {
  it("writes every demo page and its body through the server, nested and in order", async () => {
    const ws = await workspace();
    const ids = await seed(ws);
    expect(ids).toHaveLength(count(DEMO_PAGES));
    const rows = (await pool.query<{ id: string; title: string; parent_id: string | null }>("SELECT id, title, parent_id FROM app.page WHERE workspace_id = $1 ORDER BY parent_id NULLS FIRST, sort_key", [ws])).rows;
    expect(rows.filter((r) => r.parent_id === null).map((r) => r.title)).toEqual(["Welcome", "Team roadmap", "Meeting notes"]);
    expect(rows.find((r) => r.title === "Q1 goals")!.parent_id).toBe(rows.find((r) => r.title === "Team roadmap")!.id);
    for (const pageId of ids) expect(await storedText(pool, pageId)).not.toBe("");
    expect(await storedText(pool, ids[0]!)).toContain("Welcome to the workspace");
  });
});

describe("negative", () => {
  it("refuses a workspace that doesn't exist, and one that already has pages", async () => {
    await expect(seed("w_nowhere")).rejects.toThrow("no workspace w_nowhere");
    const ws = await workspace();
    await seed(ws, { pages: [{ title: "One", body: [{ type: "paragraph", attrs: { id: "b_one" } }] }] });
    await expect(seed(ws)).rejects.toThrow("already has pages");
  });

  it("refuses an invalid body before sending it", async () => {
    const ws = await workspace();
    const twice = { type: "paragraph", attrs: { id: "b_same" } };
    await expect(seed(ws, { pages: [{ title: "Bad", body: [twice, twice] }] })).rejects.toThrow("duplicate block id");
  });

  it("gives up when the sync service can't be reached", async () => {
    const ws = await workspace();
    await expect(seed(ws, { syncUrl: "ws://127.0.0.1:9", timeoutMs: 300 })).rejects.toThrow("timed out waiting for");
  });
});

describe("edge cases", () => {
  it("seeds nothing from an empty list, and a page with an empty body", async () => {
    expect(await seed(await workspace(), { pages: [] })).toEqual([]);
    const ids = await seed(await workspace(), { pages: [{ title: "", body: [] }] });
    expect(ids).toHaveLength(1);
    expect((await pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [ids[0]])).rowCount).toBe(1);
  });

  it("refuses with a token for the wrong workspace's secret", async () => {
    const ws = await workspace();
    await expect(seed(ws, { tokenSecret: "x".repeat(40), timeoutMs: 2_000 })).rejects.toThrow("the page was denied");
  });
});

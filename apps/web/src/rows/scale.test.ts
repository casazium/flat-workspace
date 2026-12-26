import type { PowerSyncDatabase } from "@powersync/node";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { FAVORITES_SQL } from "./favorites.ts";
import * as queries from "./queries.ts";
import { queueDb } from "./queue-testing.ts";
import { BELOW_SQL, GUEST_BELOW_SQL } from "./writes.ts";

/**
 * The device's queries at 10,000 pages on PowerSync itself (M2 PR 14d). PowerSync's tables are views over JSON, so a
 * query is fast only when SQLite can use the schema's indexes on those JSON expressions. The 10,000-page benchmark
 * found the sidebar's query scanning the whole table at every step down a tree: 7 seconds here, 20 or more in a
 * browser, rerun on every change. Query plans are checked, not only times, so a slow form fails on any machine.
 */

type PlanRow = { id: number; parent: number; detail: string };

/** What each step of a recursive query does to PowerSync's tables, from SQLite's query plan. */
function recursiveSteps(plan: PlanRow[]): string[] {
  const steps = new Set(plan.filter((row) => row.detail === "RECURSIVE STEP").map((row) => row.id));
  const within = (row: PlanRow): boolean => {
    for (let parent = row.parent; parent !== 0; parent = plan.find((r) => r.id === parent)?.parent ?? 0) if (steps.has(parent)) return true;
    return false;
  };
  return plan.filter((row) => within(row) && /ps_data__/.test(row.detail)).map((row) => row.detail);
}

/** A step is slow when it scans a table, or looks children up by workspace alone. */
const slowStep = (detail: string): boolean => /^SCAN ps_data__/.test(detail) || /__by_parent \(<expr>=\?\)$/.test(detail);

const plan = (db: PowerSyncDatabase, sql: string, params: unknown[]) => db.getAll<PlanRow>(`EXPLAIN QUERY PLAN ${sql}`, params);

const RECURSIVE = Object.entries(queries).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].includes("RECURSIVE"));
const ALL: Array<[string, string]> = [...RECURSIVE, ["BELOW_SQL", BELOW_SQL], ["GUEST_BELOW_SQL", GUEST_BELOW_SQL], ["FAVORITES_SQL", FAVORITES_SQL]];
const paramsOf = (sql: string) => Array.from({ length: Math.max(1, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1]))) }, () => "w");

/**
 * How long one query may take. The plan checks above catch a slow query form on any machine; this bound is a backstop.
 * The old queries took 7 s on a laptop; the fixed ones take about 0.1 s there and up to 1.2 s on a busy CI runner.
 */
const LIMIT_MS = 5_000;
/** Room for several timed queries in one test, so the bound above fails before vitest's own 5 s timeout. */
const TEST_MS = 30_000;

const AREAS = 100;
const PER_AREA = 99;
let db: PowerSyncDatabase;
let close: () => Promise<void>;

beforeAll(async () => {
  const opened = await queueDb();
  db = opened.db;
  close = opened.close;
  await db.writeTransaction(async (tx) => {
    for (let a = 1; a <= AREAS; a++) {
      await tx.execute("INSERT INTO page (id, workspace_id, parent_id, title, sort_key, scope) VALUES (?, 'w', NULL, ?, ?, 'workspace')", [`a${a}`, `Area ${a}`, String(a).padStart(4, "0")]);
      for (let c = 1; c <= PER_AREA; c++) {
        await tx.execute("INSERT INTO page (id, workspace_id, parent_id, title, sort_key, scope) VALUES (?, 'w', ?, ?, ?, 'workspace')", [`a${a}_${c}`, `a${a}`, `Page ${a}.${c}`, String(c).padStart(4, "0")]);
      }
    }
    // A guest's tree in another workspace: 1,000 pages under one top page.
    await tx.execute("INSERT INTO guest_page (id, user_id, page_id, workspace_id, parent_id, title, sort_key) VALUES ('g0', 'u', 'gp0', 'w2', NULL, 'Guest top', '0001')");
    for (let c = 1; c < 1_000; c++) {
      await tx.execute("INSERT INTO guest_page (id, user_id, page_id, workspace_id, parent_id, title, sort_key) VALUES (?, 'u', ?, 'w2', 'gp0', ?, ?)", [`g${c}`, `gp${c}`, `Guest ${c}`, String(c).padStart(4, "0")]);
    }
    // As many favorites as the server takes, the last of them under a page of the first area.
    for (let f = 1; f <= 100; f++) await tx.execute("INSERT INTO favorite (id, workspace_id, page_id, sort_key) VALUES (?, 'w', ?, ?)", [`u:a${f}_1`, `a${f}_1`, String(f).padStart(4, "0")]);
    for (let f = 1; f <= 100; f++) await tx.execute("INSERT INTO favorite (id, workspace_id, page_id, sort_key) VALUES (?, 'w2', ?, ?)", [`u:gp${f}`, `gp${f}`, String(f).padStart(4, "0")]);
  });
  await opened.drain();
}, 300_000);

afterAll(async () => {
  await close();
});

describe("positive", () => {
  test("every recursive query on the device walks trees through the indexes", async () => {
    expect(ALL.length).toBeGreaterThanOrEqual(7);
    for (const [name, sql] of ALL) {
      const steps = recursiveSteps(await plan(db, sql, paramsOf(sql)));
      // SUBTREE_SQL walks a copy it made in one pass, which SQLite indexes itself; the rest walk PowerSync's tables.
      if (name !== "SUBTREE_SQL") expect(steps.length, name).toBeGreaterThan(0);
      expect(steps.filter(slowStep), name).toEqual([]);
    }
  });

  test("the sidebar's and Private section's queries stay fast at 10,000 pages", async () => {
    for (const [sql, param] of [[queries.PAGES_SQL, "w"], [queries.PRIVATE_SQL, "w"], [queries.TRASH_SQL, "w"], [queries.SUBTREE_SQL, "a1"], [FAVORITES_SQL, "w"]] as const) {
      const started = performance.now();
      await db.getAll(sql, [param]);
      expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    }
    expect(await db.getAll(queries.PAGES_SQL, ["w"])).toHaveLength(AREAS * (PER_AREA + 1));
    expect(await db.getAll(FAVORITES_SQL, ["w"])).toHaveLength(100);
  }, TEST_MS);

  test("a guest's favorites are found through the indexes too, however many pages are shared with them", async () => {
    const whole = (await plan(db, FAVORITES_SQL, ["w2"])).map((row) => row.detail);
    expect(whole.filter((detail) => /ps_data__/.test(detail)).length).toBeGreaterThan(5);
    expect(whole.filter((detail) => /^SCAN ps_data__/.test(detail))).toEqual([]);
    expect(await db.getAll(FAVORITES_SQL, ["w2"])).toHaveLength(100);
  });

  test("a subtree is found whole, for a member and for a guest", async () => {
    const below = await db.getAll<{ id: string }>(BELOW_SQL, ["a7", "w"]);
    expect(below.map((r) => r.id).sort()).toEqual(["a7", ...Array.from({ length: PER_AREA }, (_, i) => `a7_${i + 1}`)].sort());
    expect(await db.getAll(GUEST_BELOW_SQL, ["gp0", "w2"])).toHaveLength(1_000);
  });
});

describe("negative", () => {
  test("the check flags a step written plainly, so it can fail", async () => {
    const plain = "WITH RECURSIVE down(id) AS (SELECT ?1 UNION SELECT p.id FROM page p JOIN down ON p.parent_id = down.id) SELECT id FROM down";
    const steps = recursiveSteps(await plan(db, plain, ["a1"]));
    expect(steps.some(slowStep)).toBe(true);
  });

  test("the check flags a step that names the workspace but lets SQLite start from the table", async () => {
    const order = "WITH RECURSIVE down(id) AS (SELECT ?1 UNION SELECT p.id FROM page p JOIN down ON p.workspace_id = ?2 AND p.parent_id = down.id) SELECT id FROM down";
    expect(recursiveSteps(await plan(db, order, ["a1", "w"])).some(slowStep)).toBe(true);
  });

  test("the check flags a step that keeps the order but doesn't name the workspace", async () => {
    const unnamed = "WITH RECURSIVE down(id) AS (SELECT ?1 UNION SELECT p.id FROM down CROSS JOIN page p ON p.parent_id = down.id) SELECT id FROM down";
    expect(recursiveSteps(await plan(db, unnamed, ["a1"])).some(slowStep)).toBe(true);
  });

  test("a subtree in another workspace isn't found, and an unknown page has only itself", async () => {
    expect(await db.getAll(BELOW_SQL, ["a7", "w2"])).toEqual([{ id: "a7" }]);
    expect(await db.getAll(BELOW_SQL, ["nope", "w"])).toEqual([{ id: "nope" }]);
    expect(await db.getAll(GUEST_BELOW_SQL, ["gp0", "w"])).toEqual([{ id: "gp0" }]);
  });
});

describe("edge cases", () => {
  test("a query without recursion has no steps to check", async () => {
    expect(recursiveSteps(await plan(db, queries.WORKSPACES_SQL, ["u"]))).toEqual([]);
    expect(slowStep("SEARCH ps_data__page USING INDEX ps_data__page__by_parent (<expr>=? AND <expr>=?)")).toBe(false);
    expect(slowStep("SEARCH ps_data__page USING INTEGER PRIMARY KEY (rowid=?)")).toBe(false);
  });

  test("trashing three areas leaves their 300 pages out of the sidebar, still quickly", async () => {
    await db.execute("UPDATE ps_data__page SET data = json_set(data, '$.trashed_at', '2026-12-10T00:00:00Z') WHERE id IN ('a1', 'a2', 'a3')");
    try {
      const started = performance.now();
      const pages = await db.getAll<{ id: string }>(queries.PAGES_SQL, ["w"]);
      expect(performance.now() - started).toBeLessThan(LIMIT_MS);
      expect(pages).toHaveLength((AREAS - 3) * (PER_AREA + 1));
      expect(pages.some((p) => p.id.startsWith("a2_"))).toBe(false);
      expect(await db.getAll(queries.TRASH_SQL, ["w"])).toHaveLength(3);
      // As the server marks them: every page under the three.
      await db.execute("UPDATE ps_data__page SET data = json_set(data, '$.trashed_at', '2026-12-10T00:00:00Z') WHERE id LIKE 'a1\\_%' ESCAPE '\\' OR id LIKE 'a2\\_%' ESCAPE '\\' OR id LIKE 'a3\\_%' ESCAPE '\\'");
      const again = performance.now();
      const trash = await db.getAll<{ inside: number; tables: number; rows: number }>(queries.TRASH_SQL, ["w"]);
      expect(performance.now() - again).toBeLessThan(LIMIT_MS);
      expect(trash.map((t) => t.inside)).toEqual([PER_AREA, PER_AREA, PER_AREA]);
    } finally {
      // Put back even when a check fails, so later tests see the whole workspace.
      await db.execute("UPDATE ps_data__page SET data = json_remove(data, '$.trashed_at') WHERE json_extract(data, '$.trashed_at') IS NOT NULL");
    }
  }, TEST_MS);

  test("an area moved to Private takes its 99 pages with it, on the device's view of sections", async () => {
    await db.execute("UPDATE ps_data__page SET data = json_set(data, '$.scope', 'private') WHERE id = 'a5'");
    try {
      const started = performance.now();
      const own = await db.getAll<{ id: string }>(queries.PRIVATE_SQL, ["w"]);
      expect(performance.now() - started).toBeLessThan(LIMIT_MS);
      expect(own).toHaveLength(PER_AREA + 1);
      expect(await db.getAll(queries.PAGES_SQL, ["w"])).toHaveLength((AREAS - 1) * (PER_AREA + 1));
    } finally {
      await db.execute("UPDATE ps_data__page SET data = json_set(data, '$.scope', 'workspace') WHERE id = 'a5'");
    }
  }, TEST_MS);

  test("a chain 500 pages deep is walked to the bottom", async () => {
    await db.writeTransaction(async (tx) => {
      for (let d = 1; d <= 500; d++) await tx.execute("INSERT INTO page (id, workspace_id, parent_id, title, sort_key, scope) VALUES (?, 'w', ?, 'Deep', '0001', 'workspace')", [`d${d}`, d === 1 ? "a9" : `d${d - 1}`]);
    });
    expect(await db.getAll(BELOW_SQL, ["d1", "w"])).toHaveLength(500);
    await db.execute("UPDATE ps_data__page SET data = json_set(data, '$.trashed_at', '2026-12-10T00:00:00Z') WHERE id = 'd1'");
    expect(await db.getAll(queries.PAGES_SQL, ["w"])).toHaveLength(AREAS * (PER_AREA + 1));
  });
});

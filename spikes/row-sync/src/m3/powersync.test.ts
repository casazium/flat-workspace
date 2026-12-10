import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "../db.ts";
import { until } from "../engine.ts";
import { addMember, resetPages } from "../m2/world.ts";
import type { Result } from "./apply.ts";
import { DatabaseClient } from "./client.ts";
import { startDatabaseServer } from "./server.ts";
import { benchFirstSync, firstSync, summarize } from "./timing.ts";
import { ensureM3Schema, insertDatabase, insertProperty, insertRows, pid, resetM3, tenProperties } from "./world.ts";

// M3's write contract against the real PowerSync service. In CI that is the spike's (:8089); locally, any PowerSync
// started with this checkout's powersync/sync-config.yaml (POWERSYNC_URL).
const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8089";
const [TITLE, , ESTIMATE, STATUS, , , DONE, , , SCORE] = tenProperties().map((p) => p.id) as string[] as [string, string, string, string, string, string, string, string, string, string];
let db: pg.Client;
let pool: pg.Pool;
let http: { server: Server; url: string };
const drop = new Map<string, number>();
const uploads: { user: string; results: Result[] }[] = [];
const open: DatabaseClient[] = [];

const openDevice = async (user: string) => {
  const c = await DatabaseClient.open(user, { serviceUrl: SERVICE, uploadUrl: `${http.url}/sync/upload` });
  open.push(c);
  return c;
};
/** A device holding the ws-a database's three rows and its formula. */
const device = async (user: string, rows = 3) => {
  const c = await openDevice(user);
  await until(async () => (await c.count("row_values")) === rows && (await c.definition(SCORE)) !== null, `${user}'s ${rows} rows`, 30_000);
  return c;
};
const drained = (c: DatabaseClient) => until(async () => (await c.pendingWrites()) === 0, `${c.userId}'s queue to drain`, 20_000);
const pgCells = async (id: string) => (await db.query<{ cells: Record<string, unknown> }>("SELECT cells FROM row_values WHERE id = $1", [id])).rows[0]?.cells;
const meta = (extra: Record<string, unknown> = {}) => JSON.stringify({ opId: randomUUID(), createdAt: Date.now(), ...extra });

beforeAll(async () => {
  db = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 6 });
  await ensureM3Schema(db);
  http = await startDatabaseServer(pool, {
    afterCommit: (user, results) => {
      uploads.push({ user, results });
      const left = drop.get(user) ?? 0;
      if (left === 0) return undefined;
      drop.set(user, left - 1);
      return "drop";
    },
  });
  await seed(db, { rowsA: 0, rowsB: 0 });
}, 60_000);
beforeEach(async () => {
  await resetPages(db);
  await resetM3(db);
  await insertDatabase(db, "dbA", "ws-a");
  for (const [i, p] of tenProperties().entries()) await insertProperty(db, "ws-a", "dbA", p, String(i));
  await insertRows(db, "ws-a", "dbA", 3);
  await insertDatabase(db, "dbB", "ws-b");
  await insertProperty(db, "ws-b", "dbB", { ...tenProperties()[0]!, id: pid("btitle") });
  await insertRows(db, "ws-b", "dbB", 2, { prefix: "b", people: ["carol"] });
  drop.clear();
  uploads.length = 0;
});
afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => undefined);
});
afterAll(async () => {
  await resetM3(db);
  await new Promise((r) => http.server.close(r));
  await pool.end();
  await db.end();
});

describe("positive", { timeout: 90_000 }, () => {
  it("keeps both of two offline edits to different cells of one row", async () => {
    const [alice, bob] = [await device("alice"), await device("bob")];
    await alice.goOffline();
    await bob.goOffline();
    await alice.setCells("r-0", { [TITLE]: "alice's title" });
    await bob.setCells("r-0", { [STATUS]: "blocked", [DONE]: true });
    await alice.goOnline();
    await drained(alice);
    await bob.goOnline();
    await drained(bob);
    const both = { [TITLE]: "alice's title", [STATUS]: "blocked", [DONE]: true };
    expect(await pgCells("r-0")).toMatchObject(both);
    for (const c of [alice, bob]) await until(async () => JSON.stringify(await c.row("r-0")) === JSON.stringify(await pgCells("r-0")), `${c.userId} to converge`, 20_000);
    expect(await alice.row("r-0")).toMatchObject(both);
    expect([...alice.connector.couldntSave, ...bob.connector.couldntSave]).toEqual([]);
  });

  it("applies a device's two offline edits of a formula as one chain, with no conflict", async () => {
    const bob = await device("bob");
    await bob.goOffline();
    await bob.editFormula(SCORE, `[#${ESTIMATE}] * 2`);
    await bob.editFormula(SCORE, `[#${ESTIMATE}] * 3`);
    await bob.goOnline();
    await drained(bob);
    expect(uploads.flatMap((u) => u.results.map((r) => [r.status, r.rev]))).toEqual([["applied", 1], ["applied", 2]]);
    await until(async () => (await bob.definition(SCORE))?.rev === 2, "rev 2 on bob's device", 20_000);
    expect(await bob.definition(SCORE)).toMatchObject({ source: `[#${ESTIMATE}] * 3` });
    expect(await bob.conflicts()).toEqual([]);
  });

  it("survives lost responses: retries are duplicates carrying the rev, and nothing applies twice", async () => {
    const bob = await device("bob");
    drop.set("bob", 2);
    await bob.editFormula(SCORE, "42");
    await drained(bob);
    expect(uploads.map((u) => u.results.map((r) => [r.status, r.rev]))).toEqual([[["applied", 1]], [["duplicate", 1]], [["duplicate", 1]]]);
    expect((await db.query("SELECT rev FROM formula_definition WHERE id = $1", [SCORE])).rows[0].rev).toBe(1);
    expect(bob.connector.couldntSave).toEqual([]);
  });

  it("creates rows and formula properties on a device, and they sync to others", async () => {
    const [alice, bob] = [await device("alice"), await device("bob")];
    const id = pid("total");
    await alice.addProperty("ws-a", "dbA", { id, name: "Total", type: "formula", version: 0, deletedAt: null });
    await alice.addRow("r-new", "ws-a", "dbA", { [TITLE]: "Made on a device" });
    await drained(alice);
    await until(async () => (await bob.row("r-new")) !== undefined && (await bob.definition(id)) !== null, "the new row and formula on bob's device", 20_000);
    expect(await bob.definition(id)).toMatchObject({ source: "", rev: 0 });
    expect(alice.connector.couldntSave).toEqual([]);
  });
});

describe("negative", { timeout: 90_000 }, () => {
  it("resolves two offline formula edits at the same base: the first wins, the other is kept for its author only", async () => {
    const [alice, bob] = [await device("alice"), await device("bob")];
    await alice.goOffline();
    await bob.goOffline();
    await alice.editFormula(SCORE, "1");
    await bob.editFormula(SCORE, "2");
    await alice.goOnline();
    await drained(alice);
    await bob.goOnline();
    await drained(bob);
    expect(bob.connector.couldntSave).toEqual([expect.objectContaining({ table: "formula_definition", id: SCORE, reason: "conflict" })]);
    for (const c of [alice, bob]) await until(async () => (await c.definition(SCORE))?.source === "1", `${c.userId} to have alice's formula`, 20_000);
    await until(async () => (await bob.conflicts()).length === 1, "bob's conflict on his device", 20_000);
    expect(await bob.conflicts()).toEqual([expect.objectContaining({ property_id: SCORE, author_id: "bob", source: "2", base_rev: 0 })]);
    expect(await alice.conflicts()).toEqual([]);
  });

  it("completes a transaction with one refused write: the others apply, and the device takes the server's value back", async () => {
    const bob = await device("bob");
    const before = (await bob.row("r-1"))![STATUS];
    await bob.db.writeTransaction(async (tx) => {
      await tx.execute("UPDATE row_values SET cells = json_set(cells, ?, ?), _metadata = ? WHERE id = 'r-0'", [`$.${TITLE}`, "fine", meta({ props: [TITLE] })]);
      await tx.execute("UPDATE row_values SET cells = json_set(cells, ?, ?), _metadata = ? WHERE id = 'r-1'", [`$.${STATUS}`, "not an option", meta({ props: [STATUS] })]);
      await tx.execute("UPDATE formula_definition SET source = '7', _metadata = ? WHERE id = ?", [meta({ baseRev: 0 }), SCORE]);
    });
    await drained(bob);
    expect(uploads.flatMap((u) => u.results.map((r) => r.status))).toEqual(["applied", "rejected:invalid", "applied"]);
    expect(bob.connector.couldntSave).toEqual([expect.objectContaining({ id: "r-1", reason: "rejected:invalid" })]);
    await until(async () => (await bob.row("r-1"))![STATUS] === before, "the refused value replaced by the server's", 20_000);
    expect((await pgCells("r-0"))![TITLE]).toBe("fine");
  });

  it("never sends one workspace's rows to a member of another", async () => {
    const carol = await openDevice("carol");
    await until(async () => (await carol.count("row_values")) === 2, "carol's 2 rows", 30_000);
    expect((await carol.rows()).map((r) => r.database_id)).toEqual(["dbB", "dbB"]);
    expect(await carol.count("formula_definition")).toBe(0);
  });

  it("refuses a removed member's queued cell edits, and takes the rows off their device", async () => {
    const bob = await device("bob");
    await bob.goOffline();
    await bob.setCells("r-2", { [TITLE]: "too late" });
    await db.query("DELETE FROM member WHERE workspace_id = 'ws-a' AND user_id = 'bob'");
    try {
      await bob.goOnline();
      await drained(bob);
      expect(bob.connector.couldntSave).toEqual([expect.objectContaining({ id: "r-2", reason: "rejected:not_found" })]);
      await until(async () => (await bob.count("row_values")) === 0, "ws-a's rows to leave bob's device", 20_000);
    } finally {
      await addMember(db, "ws-a", "bob", "member");
    }
  });
});

describe("edge cases", { timeout: 120_000 }, () => {
  it("syncs a cleared cell as a removed key", async () => {
    const [alice, bob] = [await device("alice"), await device("bob")];
    await alice.setCells("r-0", { [ESTIMATE]: null });
    await drained(alice);
    expect(Object.keys((await pgCells("r-0"))!)).not.toContain(ESTIMATE);
    await until(async () => !(ESTIMATE in (await bob.row("r-0"))!), "the cleared cell on bob's device", 20_000);
  });

  it("times first syncs, and refuses bad arguments", async () => {
    const opener = () => openDevice("alice");
    let warmed = 0;
    const rows = await benchFirstSync({ db, open: opener, sizes: [0, 25], runs: 2, timeoutMs: 30_000, log: () => undefined, afterWarmUp: () => void (warmed += 1) });
    expect(rows.map((r) => [r.rows, r.runs])).toEqual([[0, 2], [25, 2]]);
    expect(warmed).toBe(2);
    expect(rows.every((r) => r.median >= 0 && r.p95 >= r.median)).toBe(true);
    await expect(firstSync(opener, -1, 1_000)).rejects.toThrow(RangeError);
    await expect(benchFirstSync({ db, open: opener, sizes: [1], runs: 0 })).rejects.toThrow(RangeError);
    await expect(firstSync(opener, 1_000, 300)).rejects.toThrow(/timed out/);
  });

  it("summarizes one timing, an even count, and none", () => {
    expect(summarize([5])).toEqual({ median: 5, p95: 5 });
    expect(summarize([4, 1, 3, 2])).toEqual({ median: 3, p95: 4 });
    expect(summarize(Array.from({ length: 20 }, (_, i) => i + 1))).toEqual({ median: 11, p95: 19 });
    expect(() => summarize([])).toThrow(RangeError);
  });

  it("refuses to edit a row or formula the device doesn't hold, or an empty change", async () => {
    const bob = await device("bob");
    await expect(bob.setCells("nope", { [TITLE]: "x" })).rejects.toThrow(/isn't on this device/);
    await expect(bob.setCells("r-0", {})).rejects.toThrow(RangeError);
    await expect(bob.editFormula(pid("nope"), "1")).rejects.toThrow(/isn't on this device/);
    await bob.removeRow("r-0");
    await drained(bob);
    expect(await pgCells("r-0")).toBeUndefined();
    expect(await insertRows(db, "ws-a", "dbA", 0)).toBeUndefined();
    await expect(insertRows(db, "ws-a", "dbA", -1)).rejects.toThrow(RangeError);
    await expect(insertDatabase(db, "dbX", "ws-a", { scope: "private" })).rejects.toThrow(RangeError);
  });
});

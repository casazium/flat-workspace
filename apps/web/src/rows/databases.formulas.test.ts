import type { PowerSyncDatabase } from "@powersync/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseWrites, newProperty, readDatabases } from "./databases.ts";
import { queueDb } from "./queue-testing.ts";

/**
 * Formulas on PowerSync's real upload queue (M3 PR 5b): a new formula's property and definition, edits naming the
 * revision they build on or continuing this device's last edit, and lost edits read back and dismissed. The server's
 * side of the contract is tested in apps/server (decision 0046); these tests check what the device sends it.
 */
let q: Awaited<ReturnType<typeof queueDb>>;
let db: PowerSyncDatabase;
beforeEach(async () => {
  q = await queueDb();
  db = q.db;
});
afterEach(async () => q.close());

type Entry = { op: string; table: string; id: string; data: Record<string, unknown>; metadata: Record<string, unknown> | undefined; tx: number };
async function queued(): Promise<Entry[]> {
  const out: Entry[] = [];
  for (let tx = await db.getNextCrudTransaction(); tx !== null; tx = await db.getNextCrudTransaction()) {
    for (const c of tx.crud) out.push({ op: c.op, table: c.table, id: c.id, data: (c.opData ?? {}) as Record<string, unknown>, metadata: c.metadata === undefined ? undefined : JSON.parse(c.metadata), tx: tx.transactionId ?? -1 });
    await tx.complete();
  }
  return out;
}
let ids = 0;
const writes = () => databaseWrites(db, { userId: "u_me", now: () => 1_765_000_000_000, newId: (prefix: string) => `${prefix}_${++ids}` });
const reads = () => readDatabases((sql, params) => db.getAll(sql, params));

async function serverDatabase() {
  await db.execute("INSERT INTO page (id, workspace_id, parent_id, scope, kind, title, sort_key) VALUES ('d_1', 'w_1', NULL, 'workspace', 'database', 'Tasks', 'a0000')");
  await q.drain();
}
/** The server's answer synced back: the definition at `rev` with `source`. */
async function synced(id: string, rev: number, source: string) {
  await db.execute("UPDATE formula_definition SET rev = ?, source = ? WHERE id = ?", [rev, source, id]);
  await q.drain();
}

describe("positive", () => {
  it("adds a formula: its property and its definition at revision 0, in one transaction, with only the columns the server takes", async () => {
    await serverDatabase();
    const id = await writes().addFormula("d_1", "Total");
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table, e.id])).toEqual([
      ["PUT", "database_property", id],
      ["PUT", "formula_definition", id],
    ]);
    expect(entries[0]!.tx).toBe(entries[1]!.tx);
    expect(JSON.parse(String(entries[0]!.data["property"]))).toEqual({ id, name: "Total", version: 0, deletedAt: null, type: "formula" });
    expect(entries[1]!.data).toEqual({ database_id: "d_1", language_version: 1, source: "", rev: 0 });
    expect(entries[1]!.metadata).toEqual({ opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 });
    // The chain is this device's alone: nothing of it is queued.
    expect(await db.getAll("SELECT op_id AS opId, base_rev AS baseRev FROM formula_chain WHERE id = ?", [id])).toEqual([{ opId: entries[1]!.metadata!["opId"], baseRev: 0 }]);
    expect((await reads().database("d_1"))!.definitions).toEqual([expect.objectContaining({ propertyId: id, source: "", rev: 0, languageVersion: 1 })]);
  });

  it("continues this device's own edits until their result syncs back, then names the new revision", async () => {
    await serverDatabase();
    const id = await writes().addFormula("d_1", "Total");
    await writes().setFormula(id, "1", 1, 0);
    await writes().setFormula(id, "2", 1, 0);
    // The server applied both: revision 2 comes back.
    const first = await queued();
    await synced(id, 2, "2");
    await writes().setFormula(id, "3", 1, 2);
    const edits = [...first, ...(await queued())].filter((e) => e.op === "PATCH");
    expect(edits.map((e) => [e.data, e.metadata])).toEqual([
      [{ source: "1" }, { opId: expect.any(String), createdAt: 1_765_000_000_000, baseRev: 0, afterOpId: first[1]!.metadata!["opId"] }],
      [{ source: "2" }, { opId: expect.any(String), createdAt: 1_765_000_000_000, baseRev: 0, afterOpId: first[2]!.metadata!["opId"] }],
      [{ source: "3" }, { opId: expect.any(String), createdAt: 1_765_000_000_000, baseRev: 2 }],
    ]);
  });

  it("reads this person's lost edits on the database's formulas, oldest first, and dismisses one on the server too", async () => {
    await serverDatabase();
    const id = await writes().addFormula("d_1", "Total");
    await queued();
    for (const [conflict, at] of [
      ["i_1:o_b", "2026-12-10T02:00:00.000Z"],
      ["i_1:o_a", "2026-12-10T01:00:00.000Z"],
    ] as const) {
      await db.execute("INSERT INTO property_conflicts (id, workspace_id, property_id, source, language_version, base_rev, created_at) VALUES (?, 'w_1', ?, '9', 1, 0, ?)", [conflict, id, at]);
    }
    await db.execute("INSERT INTO property_conflicts (id, workspace_id, property_id, source, language_version, base_rev, created_at) VALUES ('i_1:o_x', 'w_1', 'p_elsewhere0000000000000000', '0', 1, 0, '2026-12-10T00:00:00.000Z')");
    await q.drain();
    expect((await reads().database("d_1"))!.conflicts).toEqual([
      { id: "i_1:o_a", propertyId: id, source: "9", languageVersion: 1, baseRev: 0, createdAt: "2026-12-10T01:00:00.000Z" },
      { id: "i_1:o_b", propertyId: id, source: "9", languageVersion: 1, baseRev: 0, createdAt: "2026-12-10T02:00:00.000Z" },
    ]);
    await writes().dismissConflict("i_1:o_a");
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table, e.id])).toEqual([["DELETE", "property_conflicts", "i_1:o_a"]]);
    expect(entries[0]!.metadata).toEqual({ opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 });
    expect((await reads().database("d_1"))!.conflicts.map((c) => c.id)).toEqual(["i_1:o_b"]);
  });
});

describe("negative", () => {
  it("refuses an edit to a formula whose definition isn't on the device, and a formula in a database it doesn't hold", async () => {
    await serverDatabase();
    const property = newProperty("p_total000000000000000000", "Total", "text");
    await db.execute("INSERT INTO database_property (id, database_id, workspace_id, position, property) VALUES (?, 'd_1', 'w_1', 'a0', ?)", [
      property.id,
      JSON.stringify({ ...property, type: "formula" }),
    ]);
    await q.drain();
    await expect(writes().setFormula(property.id, "1", 1, 0)).rejects.toThrow("isn't on this device yet");
    await expect(writes().addFormula("d_none", "Total")).rejects.toThrow("isn't on this device");
    expect(await queued()).toEqual([]);
    expect(await db.getAll("SELECT id FROM formula_chain")).toEqual([]);
  });

  it("names the revision the person was shown, not a newer one the device holds, so someone else's edit isn't overwritten", async () => {
    await serverDatabase();
    const id = await writes().addFormula("d_1", "Total");
    await queued();
    // Someone else's edit arrives while the editor still shows revision 0.
    await synced(id, 1, "41");
    await writes().setFormula(id, "1", 1, 0);
    const [edit] = await queued();
    expect(edit!.metadata).toEqual({ opId: expect.any(String), createdAt: 1_765_000_000_000, baseRev: 0 });
  });
});

describe("edge cases", () => {
  it("doesn't continue an edit made from another revision, and keeps one chain per formula", async () => {
    await serverDatabase();
    const a = await writes().addFormula("d_1", "A");
    const b = await writes().addFormula("d_1", "B");
    await queued();
    await synced(a, 3, "x");
    await writes().setFormula(a, "1", 1, 3);
    await writes().setFormula(b, "2", 1, 0);
    await writes().setFormula(a, "3", 1, 3);
    const edits = (await queued()).filter((e) => e.op === "PATCH");
    expect(edits.map((e) => [e.id, e.metadata!["baseRev"], "afterOpId" in e.metadata!])).toEqual([
      [a, 3, false],
      [b, 0, true],
      [a, 3, true],
    ]);
    expect(edits[2]!.metadata!["afterOpId"]).toBe(edits[0]!.metadata!["opId"]);
    expect((await db.getAll<{ id: string }>("SELECT id FROM formula_chain ORDER BY id")).map((r) => r.id)).toEqual([a, b].sort());
  });

  it("writes nothing for a source that is the same as before, so the next edit continues the last one queued", async () => {
    await serverDatabase();
    const id = await writes().addFormula("d_1", "Total");
    const [, created] = await queued();
    await writes().setFormula(id, "", 1, 0);
    expect(await queued()).toEqual([]);
    await writes().setFormula(id, "1", 1, 0);
    await writes().setFormula(id, "1", 1, 0);
    const edits = await queued();
    expect(edits.map((e) => e.data)).toEqual([{ source: "1" }]);
    // It follows the definition's creation, which the server has: not an edit that was never sent.
    expect(edits[0]!.metadata!["afterOpId"]).toBe(created!.metadata!["opId"]);
  });
});

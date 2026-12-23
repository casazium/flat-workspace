import type { PowerSyncDatabase } from "@powersync/node";
import type { Property } from "@workspace/schema";
import { titlePropertyId } from "@workspace/schema/title";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseWrites, newProperty, readDatabases } from "./databases.ts";
import { queueDb } from "./queue-testing.ts";

/**
 * Relations, rollups and links on PowerSync's real queue (M3 PR 5): what each write queues, and what reads back. The
 * server takes a link with only its database, relation and two rows, and writes a two-way relation's mirror itself
 * (decision 0047), so the device queues one edge per link.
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
const hours: Property = newProperty("p_hours0000000000000000000", "Hours", "number");
const property = (json: unknown) => JSON.parse(String(json)) as Property;

/** Projects (d_1) and Tasks (d_2) in the workspace's section, Notes (d_3) in a Private one; two rows each. */
async function serverDatabases() {
  const page = (id: string, kind: string, parent: string | null, title: string, scope = "workspace", trashed: string | null = null) =>
    db.execute("INSERT INTO page (id, workspace_id, parent_id, scope, kind, title, sort_key, trashed_at) VALUES (?, 'w_1', ?, ?, ?, ?, ?, ?)", [id, parent, scope, kind, title, `a${id}`, trashed]);
  await page("d_1", "database", null, "Projects");
  await page("d_2", "database", null, "Tasks");
  await page("d_3", "database", null, "Notes", "private:u_ada");
  await db.execute("INSERT INTO database_property (id, database_id, workspace_id, position, property) VALUES (?, 'd_2', 'w_1', 'a0', ?)", [hours.id, JSON.stringify(hours)]);
  for (const [row, database, title] of [
    ["r_p1", "d_1", "Launch"],
    ["r_p2", "d_1", "Retire"],
    ["r_t1", "d_2", "Design"],
    ["r_t2", "d_2", "Build"],
    ["r_n1", "d_3", "Private note"],
  ] as const) {
    await page(row, "row", database, title, database === "d_3" ? "private:u_ada" : "workspace");
    await db.execute("INSERT INTO row_values (id, database_id, workspace_id, cells) VALUES (?, ?, 'w_1', ?)", [row, database, row === "r_t1" ? JSON.stringify({ [hours.id]: 3 }) : "{}"]);
  }
  await page("r_gone", "row", "d_2", "Gone", "workspace", "2026-12-10T00:00:00.000Z");
  await q.drain();
}

describe("positive", () => {
  it("adds a two-way relation: both properties in one transaction, each naming the other", async () => {
    await serverDatabases();
    const id = await writes().addRelation("d_1", "Tasks", "d_2", { name: "Project" });
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table])).toEqual([
      ["PUT", "database_property"],
      ["PUT", "database_property"],
    ]);
    expect(entries[0]!.tx).toBe(entries[1]!.tx);
    const [mine, theirs] = entries.map((e) => property(e.data["property"]));
    expect(mine).toEqual({ id, name: "Tasks", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "d_2", backlinkPropertyId: theirs!.id });
    expect(theirs).toEqual({ id: theirs!.id, name: "Project", version: 0, deletedAt: null, type: "relation", targetDatabaseId: "d_1", backlinkPropertyId: id });
    expect(entries[0]!.data).toMatchObject({ database_id: "d_1", workspace_id: "w_1" });
    // The mirror goes last on Tasks, after Hours.
    expect(entries[1]!.data).toMatchObject({ database_id: "d_2", workspace_id: "w_1", position: "a1" });
    for (const e of entries) expect(e.metadata).toEqual({ opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 });
  });

  it("links and unlinks rows, queueing only the columns the server takes, and reads the links and the related database back", async () => {
    await serverDatabases();
    const relation = await writes().addRelation("d_1", "Tasks", "d_2");
    await writes().link("r_p1", relation, "r_t2");
    await writes().link("r_p1", relation, "r_t1");
    const data = (await reads().database("d_1"))!;
    expect(data.edges["r_p1"]![relation]!.map((e) => e.to)).toEqual(["r_t2", "r_t1"]);
    expect(data.related.map((d) => [d.id, d.rows.map((r) => r.title)])).toEqual([["d_2", ["Design", "Build"]]]);
    await writes().unlink(data.edges["r_p1"]![relation]![0]!.id);
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table])).toEqual([
      ["PUT", "database_property"],
      ["PUT", "relation_edge"],
      ["PUT", "relation_edge"],
      ["DELETE", "relation_edge"],
    ]);
    expect(property(entries[0]!.data["property"])).not.toHaveProperty("backlinkPropertyId");
    expect(entries[1]!.data).toEqual({ database_id: "d_1", property_id: relation, from_row: "r_p1", to_row: "r_t2" });
    expect(entries[3]!.id).toBe(entries[1]!.id);
    expect(entries.map((e) => typeof e.metadata?.["opId"])).toEqual(["string", "string", "string", "string"]);
    expect((await reads().database("d_1"))!.edges["r_p1"]![relation]!.map((e) => e.to)).toEqual(["r_t1"]);
  });

  it("adds a rollup over a relation, reading the related rows' name or a property", async () => {
    await serverDatabases();
    const relation = await writes().addRelation("d_1", "Tasks", "d_2");
    const sum = await writes().addRollup("d_1", "Hours", { relationPropertyId: relation, targetPropertyId: hours.id, aggregate: "sum" });
    const names = await writes().addRollup("d_1", "Task names", { relationPropertyId: relation, targetPropertyId: titlePropertyId("d_2"), aggregate: "showAll" });
    const entries = await queued();
    expect(property(entries[1]!.data["property"])).toEqual({ id: sum, name: "Hours", version: 0, deletedAt: null, type: "rollup", relationPropertyId: relation, targetPropertyId: hours.id, aggregate: "sum" });
    expect(property(entries[2]!.data["property"])).toMatchObject({ id: names, targetPropertyId: titlePropertyId("d_2"), aggregate: "showAll" });
    expect(entries.map((e) => e.data["position"])).toEqual(["a0000", "a0001", "a0002"]);
  });
});

describe("negative", () => {
  it("refuses a relation to a database in another section, or one the device doesn't hold, queueing nothing", async () => {
    await serverDatabases();
    await expect(writes().addRelation("d_1", "Notes", "d_3")).rejects.toThrow("same section");
    await expect(writes().addRelation("d_1", "Notes", "d_none", { name: "Back" })).rejects.toThrow("isn't on this device");
    await expect(writes().addRelation("d_none", "Tasks", "d_2")).rejects.toThrow("isn't on this device");
    expect(await queued()).toEqual([]);
  });

  it("refuses a rollup through anything but a relation", async () => {
    await serverDatabases();
    await expect(writes().addRollup("d_2", "Sum", { relationPropertyId: hours.id, targetPropertyId: hours.id, aggregate: "sum" })).rejects.toThrow("through a relation");
    await expect(writes().addRollup("d_2", "Sum", { relationPropertyId: "p_none000000000000000000", targetPropertyId: hours.id, aggregate: "sum" })).rejects.toThrow("isn't on this device");
    expect(await queued()).toEqual([]);
  });

  it("refuses a link through a non-relation or deleted relation, from or to a missing or trashed row, or to another database's row", async () => {
    await serverDatabases();
    const relation = await writes().addRelation("d_1", "Tasks", "d_2");
    await queued();
    await expect(writes().link("r_t1", hours.id, "r_t2")).rejects.toThrow("relation isn't on this device");
    await expect(writes().link("r_none", relation, "r_t1")).rejects.toThrow("row isn't on this device");
    await expect(writes().link("r_p1", relation, "r_gone")).rejects.toThrow("row isn't on this device");
    await expect(writes().link("r_p1", relation, "r_p2")).rejects.toThrow("another database");
    const [row] = await db.getAll<{ property: string }>("SELECT property FROM database_property WHERE id = ?", [relation]);
    await db.execute("UPDATE database_property SET property = ? WHERE id = ?", [JSON.stringify({ ...property(row!.property), deletedAt: "2026-12-10T00:00:00.000Z" }), relation]);
    await queued();
    await expect(writes().link("r_p1", relation, "r_t1")).rejects.toThrow("relation isn't on this device");
    expect(await queued()).toEqual([]);
  });
});

describe("edge cases", () => {
  it("links rows already linked once, and unlinks a link that's gone without queueing anything", async () => {
    await serverDatabases();
    const relation = await writes().addRelation("d_1", "Tasks", "d_2");
    await writes().link("r_p1", relation, "r_t1");
    await writes().link("r_p1", relation, "r_t1");
    await writes().unlink("e_none");
    expect((await queued()).map((e) => e.table)).toEqual(["database_property", "relation_edge"]);
  });

  it("relates a database to itself, two-way: both properties on it, and its rows as their own targets", async () => {
    await serverDatabases();
    const id = await writes().addRelation("d_1", "Blocks", "d_1", { name: "Blocked by" });
    await writes().link("r_p1", id, "r_p2");
    const data = (await reads().database("d_1"))!;
    expect(data.properties.map((p) => p.property.name)).toEqual(["Blocks", "Blocked by"]);
    expect(data.related).toEqual([]);
    expect(data.edges["r_p1"]![id]!.map((e) => e.to)).toEqual(["r_p2"]);
  });

  it("reads databases two relations away, once each, and lists the databases a relation may link to", async () => {
    await serverDatabases();
    await writes().addRelation("d_1", "Tasks", "d_2", { name: "Project" });
    await writes().addRelation("d_2", "Again", "d_1");
    expect((await reads().database("d_2"))!.related.map((d) => d.id)).toEqual(["d_1"]);
    expect(await reads().databases("w_1", "workspace")).toEqual([
      { id: "d_1", title: "Projects", propertyNames: ["Tasks"] },
      { id: "d_2", title: "Tasks", propertyNames: ["Hours", "Project", "Again"] },
    ]);
    expect(await reads().databases("w_1", "private:u_ada")).toEqual([{ id: "d_3", title: "Notes", propertyNames: [] }]);
    expect(await reads().databases("w_2", "workspace")).toEqual([]);
  });
});

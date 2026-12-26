import type { PowerSyncDatabase } from "@powersync/node";
import type { Property, View } from "@workspace/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { databaseWrites, newProperty, readDatabases } from "./databases.ts";
import { queueDb } from "./queue-testing.ts";

/**
 * Views and rows moved by hand on PowerSync's real queue (M3 PR 4): what each write queues, in what order, and what
 * reads back. A card dropped in another board column moves and changes its value in one transaction, so the server
 * never sees one without the other.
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
const status: Property = { ...newProperty("p_status000000000000000000", "Status", "select"), options: [{ id: "o_todo", name: "To do" }, { id: "o_done", name: "Done" }] } as Property;

/** A database with a select and three rows, as the server sent them. */
async function serverDatabase() {
  await db.execute("INSERT INTO page (id, workspace_id, parent_id, scope, kind, title, sort_key) VALUES ('d_1', 'w_1', NULL, 'workspace', 'database', 'Tasks', 'a0000')");
  await db.execute("INSERT INTO database_property (id, database_id, workspace_id, position, property) VALUES (?, 'd_1', 'w_1', 'a0', ?)", [status.id, JSON.stringify(status)]);
  for (const [i, id] of ["r_1", "r_2", "r_3"].entries()) {
    await db.execute("INSERT INTO page (id, workspace_id, parent_id, scope, kind, title, sort_key) VALUES (?, 'w_1', 'd_1', 'workspace', 'row', ?, ?)", [id, `Row ${i + 1}`, `a000${i}`]);
    await db.execute("INSERT INTO row_values (id, database_id, workspace_id, cells) VALUES (?, 'd_1', 'w_1', '{}')", [id]);
  }
  await q.drain();
}
const board = (): Omit<View, "id" | "databaseId"> => ({ name: "Board", type: "board", groupByPropertyId: status.id, filters: [], sorts: [], hiddenPropertyIds: [] });

describe("positive", () => {
  it("adds a view last, changes it and deletes it, each queued as the server takes it", async () => {
    await serverDatabase();
    const first = await writes().addView("d_1", board());
    const second = await writes().addView("d_1", { ...board(), name: "Second" });
    const view = (await reads().database("d_1"))!.views.find((v) => v.view.id === first)!.view;
    await writes().editView(view.id, (v) => ({ ...v, sorts: [{ propertyId: "title", direction: "desc" }] }));
    await writes().deleteView(second);
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table, e.id])).toEqual([
      ["PUT", "database_view", first],
      ["PUT", "database_view", second],
      ["PATCH", "database_view", first],
      ["DELETE", "database_view", second],
    ]);
    // Every change carries its opId, the delete too: the uploader sets aside a change without one, unsent.
    expect(entries.map((e) => typeof e.metadata?.["opId"])).toEqual(["string", "string", "string", "string"]);
    expect(entries[0]!.data).toMatchObject({ database_id: "d_1", workspace_id: "w_1", position: "a0000" });
    expect(entries[1]!.data).toMatchObject({ position: "a0001" });
    expect(JSON.parse(String(entries[2]!.data["view"]))).toMatchObject({ id: first, databaseId: "d_1", sorts: [{ propertyId: "title", direction: "desc" }] });
    expect((await reads().database("d_1"))!.views.map((v) => v.view.name)).toEqual(["Board"]);
  });

  it("moves rows by their keys, and a card with its new value in one transaction", async () => {
    await serverDatabase();
    await writes().moveRows([{ id: "r_3", sortKey: "0V" }]);
    await writes().moveRows([{ id: "r_1", sortKey: "a0002V" }], { rowId: "r_1", cells: { [status.id]: "o_done" } });
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table, e.id])).toEqual([
      ["PATCH", "page", "r_3"],
      ["PATCH", "page", "r_1"],
      ["PATCH", "row_values", "r_1"],
    ]);
    expect(entries[1]!.tx).toBe(entries[2]!.tx);
    expect(entries[0]!.tx).not.toBe(entries[1]!.tx);
    expect(entries[2]!.metadata).toMatchObject({ props: [status.id] });
    expect((await reads().database("d_1"))!.rows.map((r) => [r.id, r.cells])).toEqual([
      ["r_3", {}],
      ["r_2", {}],
      ["r_1", { [status.id]: "o_done" }],
    ]);
  });

  it("adds a row with a board column's value", async () => {
    await serverDatabase();
    const id = await writes().addRow("d_1", { [status.id]: "o_todo" });
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table])).toEqual([
      ["PUT", "page"],
      ["PUT", "row_values"],
    ]);
    expect(JSON.parse(String(entries[1]!.data["cells"]))).toEqual({ [status.id]: "o_todo" });
    expect((await reads().database("d_1"))!.rows.at(-1)).toMatchObject({ id, sortKey: "a0003", cells: { [status.id]: "o_todo" } });
  });
});

describe("negative", () => {
  it("refuses to change a view or move a row the device doesn't hold, and queues nothing of that transaction", async () => {
    await serverDatabase();
    await expect(writes().editView("v_none", (v) => v)).rejects.toThrow("This view isn't on this device.");
    await expect(writes().moveRows([{ id: "r_1", sortKey: "b" }, { id: "r_none", sortKey: "c" }])).rejects.toThrow("This row isn't on this device.");
    await expect(writes().moveRows([{ id: "d_1", sortKey: "b" }])).rejects.toThrow("This row isn't on this device.");
    await expect(writes().moveRows([{ id: "r_1", sortKey: "b" }], { rowId: "r_none", cells: { [status.id]: "o_done" } })).rejects.toThrow("This row isn't on this device.");
    await expect(writes().addView("d_none", board())).rejects.toThrow("This database isn't on this device.");
    expect(await queued()).toEqual([]);
    expect((await reads().database("d_1"))!.rows.map((r) => r.sortKey)).toEqual(["a0000", "a0001", "a0002"]);
  });
});

describe("edge cases", () => {
  it("queues nothing for deleting a view twice, a move to the same key, or an empty move", async () => {
    await serverDatabase();
    const id = await writes().addView("d_1", board());
    await writes().deleteView(id);
    await queued();
    await writes().deleteView(id);
    await writes().moveRows([{ id: "r_1", sortKey: "a0000" }]);
    await writes().moveRows([]);
    expect(await queued()).toEqual([]);
  });

  it("sends the parts of a view a change touched, made from the view as it is stored, and nothing when none did", async () => {
    await serverDatabase();
    const id = await writes().addView("d_1", board());
    await queued();
    await writes().editView(id, (v) => ({ ...v, columnWidths: { title: 300 } }));
    // The second starts from what the first wrote, though its caller never read it.
    await writes().editView(id, (v) => ({ ...v, name: "Mine", columnWidths: { ...v.columnWidths, [status.id]: 90 } }));
    await writes().editView(id, (v) => ({ ...v, columnWidths: { [status.id]: 90, title: 300 } }));
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.id, e.metadata!["props"]])).toEqual([["PATCH", id, ["width:title"]], ["PATCH", id, ["name", `width:${status.id}`]]]);
    expect(JSON.parse(String(entries[1]!.data["view"]))).toEqual({ ...board(), id, databaseId: "d_1", name: "Mine", columnWidths: { title: 300, [status.id]: 90 } });
  });
});

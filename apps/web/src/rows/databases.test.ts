import type { PowerSyncDatabase } from "@powersync/node";
import type { Property } from "@workspace/schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  cellMetadata,
  databaseWrites,
  freeName,
  nameProblem,
  newProperty,
  objectOf,
  PICKABLE_TYPES,
  randomPropertyId,
  graphStatusOf,
  readDatabases,
  retyped,
  withOptions,
} from "./databases.ts";
import { queueDb } from "./queue-testing.ts";

/**
 * Database writes and reads on PowerSync's real queue (M3 PR 3): what each write queues, with what metadata, in what
 * order, and what the table reads back. The server relies on the order (pages before their values) and on a cell
 * edit's `props` (decision 0046); both are checked on the queue itself.
 */
let q: Awaited<ReturnType<typeof queueDb>>;
let db: PowerSyncDatabase;
beforeEach(async () => {
  q = await queueDb();
  db = q.db;
});
afterEach(async () => q.close());

type Entry = { op: string; table: string; id: string; data: Record<string, unknown>; metadata: Record<string, unknown> | undefined };
async function queued(): Promise<Entry[]> {
  const out: Entry[] = [];
  for (let tx = await db.getNextCrudTransaction(); tx !== null; tx = await db.getNextCrudTransaction()) {
    for (const c of tx.crud) out.push({ op: c.op, table: c.table, id: c.id, data: (c.opData ?? {}) as Record<string, unknown>, metadata: c.metadata === undefined ? undefined : JSON.parse(c.metadata) });
    await tx.complete();
  }
  return out;
}
let ids = 0;
const options = { now: () => 1_765_000_000_000, newId: (prefix: string) => `${prefix}_${++ids}`, newPropertyId: () => `p_${"x".repeat(20)}${String(++ids).padStart(4, "0")}` };
const writes = () => databaseWrites(db, options);
const reads = () => readDatabases((sql, params) => db.getAll(sql, params));
const json = (v: unknown) => JSON.parse(String(v)) as Record<string, unknown>;

/** A page as the server sent it: written, then taken off the queue. */
async function serverPage(id: string, over: Record<string, string | null> = {}) {
  const row = { workspace_id: "w_1", parent_id: null, scope: "workspace", kind: null, title: "T", sort_key: "a0000", trashed_at: null, ...over };
  await db.execute(`INSERT INTO page (id, ${Object.keys(row).join(", ")}) VALUES (?, ${Object.keys(row).map(() => "?").join(", ")})`, [id, ...Object.values(row)]);
  await q.drain();
}
/** A guest's own row for a page shared with them, as the server sent it (M3 PR 6b): no \`page\` row for it. */
async function guestRow(pageId: string, over: Record<string, string | null> = {}) {
  const row = { user_id: "u_g", page_id: pageId, workspace_id: "w_1", level: "edit", kind: "database", parent_id: null, title: "Shared", sort_key: "a0000", trashed_at: null, ...over };
  await db.execute(`INSERT INTO guest_page (id, ${Object.keys(row).join(", ")}) VALUES (?, ${Object.keys(row).map(() => "?").join(", ")})`, [`u_g:${pageId}`, ...Object.values(row)]);
  await q.drain();
}
/** The server's graph status of a property, as it syncs to a guest. */
async function serverStatus(propertyId: string, databaseId: string, state = "ok", effectiveVersion = 1, dateTarget = 0) {
  await db.execute("INSERT INTO formula_graph_status (id, database_id, state, effective_version, date_target) VALUES (?, ?, ?, ?, ?)", [propertyId, databaseId, state, effectiveVersion, dateTarget]);
  await q.drain();
}
/** A database with one text property and one select, as the server sent them. */
async function serverDatabase(id = "d_1", scope = "workspace") {
  await serverPage(id, { kind: "database", scope });
  const text = newProperty("p_text0000000000000000000", "Notes", "text");
  const status: Property = { ...newProperty("p_status000000000000000000", "Status", "select"), options: [{ id: "o_todo", name: "To do" }] } as Property;
  for (const [i, p] of [text, status].entries()) {
    await db.execute("INSERT INTO database_property (id, database_id, workspace_id, position, property) VALUES (?, ?, 'w_1', ?, ?)", [p.id, id, `a${i}`, JSON.stringify(p)]);
  }
  await q.drain();
  return { text, status };
}

describe("positive", () => {
  it("makes a database: its page, then its table view, in one transaction, in the order the server needs", async () => {
    const id = await writes().create("w_1", null);
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table])).toEqual([
      ["PUT", "page"],
      ["PUT", "database_view"],
    ]);
    expect(entries[0]!).toMatchObject({ id, data: { workspace_id: "w_1", scope: "workspace", kind: "database", title: "", sort_key: "a0000" } });
    expect(json(entries[1]!.data["view"])).toEqual({ id: entries[1]!.id, databaseId: id, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] });
    expect(entries[1]!.data).toMatchObject({ database_id: id, workspace_id: "w_1" });
    for (const e of entries) expect(e.metadata).toEqual({ opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 });
    expect(await reads().database(id)).toEqual({
      id,
      title: "",
      workspaceId: "w_1",
      scope: "workspace",
      properties: [],
      views: [{ view: expect.objectContaining({ name: "Table" }), position: "a0000" }],
      rows: [],
      edges: {},
      definitions: [],
      related: [],
      conflicts: [],
    });
  });

  it("adds rows last in the database, each with its values, in the database's section", async () => {
    await serverDatabase("d_1", "private");
    const a = await writes().addRow("d_1");
    const b = await writes().addRow("d_1");
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table, e.id])).toEqual([
      ["PUT", "page", a],
      ["PUT", "row_values", a],
      ["PUT", "page", b],
      ["PUT", "row_values", b],
    ]);
    expect(entries[0]!.data).toMatchObject({ parent_id: "d_1", kind: "row", scope: "private", sort_key: "a0000" });
    expect(entries[2]!.data).toMatchObject({ sort_key: "a0001" });
    expect(entries[1]!.data).toEqual({ database_id: "d_1", workspace_id: "w_1", cells: "{}" });
    expect((await reads().database("d_1"))!.rows.map((r) => r.id)).toEqual([a, b]);
  });

  it("edits cells with the properties it changed in the metadata, keeping the rest of the row", async () => {
    const { text, status } = await serverDatabase();
    const row = await writes().addRow("d_1");
    await queued();
    await writes().setCells(row, { [text.id]: "first" });
    await writes().setCells(row, { [status.id]: "o_todo" });
    await writes().setCells(row, { [text.id]: null });
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table, e.metadata?.["props"]])).toEqual([
      ["PATCH", "row_values", [text.id]],
      ["PATCH", "row_values", [status.id]],
      ["PATCH", "row_values", [text.id]],
    ]);
    expect(entries.map((e) => json(e.data["cells"]))).toEqual([{ [text.id]: "first" }, { [text.id]: "first", [status.id]: "o_todo" }, { [status.id]: "o_todo" }]);
    expect((await reads().database("d_1"))!.rows[0]!.cells).toEqual({ [status.id]: "o_todo" });
  });

  it("adds a select's new options and sets the cell in one transaction, by the new options' ids", async () => {
    const { status } = await serverDatabase();
    const row = await writes().addRow("d_1");
    await queued();
    await writes().setCells(row, { [status.id]: "Doing" }, { [status.id]: ["Doing"] });
    const tx = await db.getNextCrudTransaction();
    expect(tx!.crud.map((c) => c.table)).toEqual(["database_property", "row_values"]);
    await tx!.complete();
    const data = (await reads().database("d_1"))!;
    const made = data.properties.find((p) => p.property.id === status.id)!.property as Extract<Property, { options: unknown }>;
    expect(made.options.map((o) => o.name)).toEqual(["To do", "Doing"]);
    expect(made.version).toBe(1);
    expect(data.rows[0]!.cells).toEqual({ [status.id]: made.options[1]!.id });
  });

  it("adds, renames, retypes, deletes, restores and swaps properties", async () => {
    const { text, status } = await serverDatabase();
    const id = await writes().addProperty("d_1", "Due", "date");
    await writes().setProperty({ ...newProperty(id, "Due date", "date"), version: 1 });
    await writes().setProperty(retyped(text, "number"));
    await writes().setProperty({ ...status, deletedAt: "2026-12-10T00:00:00.000Z" });
    await writes().swap(text.id, id);
    const entries = await queued();
    expect(entries.map((e) => [e.op, e.table, e.id])).toEqual([
      ["PUT", "database_property", id],
      ["PATCH", "database_property", id],
      ["PATCH", "database_property", text.id],
      ["PATCH", "database_property", status.id],
      ["PATCH", "database_property", text.id],
      ["PATCH", "database_property", id],
    ]);
    expect(entries[0]!.data).toMatchObject({ database_id: "d_1", workspace_id: "w_1", position: "a2" });
    expect(entries[4]!.data).toEqual({ position: "a2" });
    expect(entries[5]!.data).toEqual({ position: "a0" });
    const data = (await reads().database("d_1"))!;
    expect(data.properties.map((p) => [p.property.name, p.property.type, p.property.deletedAt])).toEqual([
      ["Due date", "date", null],
      ["Status", "select", "2026-12-10T00:00:00.000Z"],
      ["Notes", "number", null],
    ]);
  });

  it("reads a row by id with its database's title and section", async () => {
    await serverPage("d_p", { kind: "database", scope: "private", title: "Tasks" });
    await serverPage("r_1", { kind: "row", parent_id: "d_p", scope: "private", title: "First" });
    expect(await reads().rowPage("r_1")).toEqual({ id: "r_1", parentId: "d_p", title: "First", icon: null, sortKey: "a0000", trashedAt: null, kind: "row", databaseTitle: "Tasks", private: true });
  });

  it("reads, lists and writes a database a guest holds through their own row, with its rows in page", async () => {
    await guestRow("d_g", { title: "Shared tasks" });
    await serverPage("r_1", { kind: "row", parent_id: "d_g", title: "First" });
    const data = await reads().database("d_g");
    expect(data).toMatchObject({ id: "d_g", workspaceId: "w_1", title: "Shared tasks", scope: "workspace" });
    expect(data!.rows.map((r) => r.title)).toEqual(["First"]);
    expect(await reads().rowPage("r_1")).toMatchObject({ parentId: "d_g", databaseTitle: "Shared tasks", private: false });
    expect((await reads().databases("w_1", "workspace")).map((d) => d.id)).toEqual(["d_g"]);
    const row = await writes().addRow("d_g");
    const [page] = await queued();
    expect(page).toMatchObject({ op: "PUT", table: "page", id: row, data: { kind: "row", parent_id: "d_g", scope: "workspace", workspace_id: "w_1" } });
  });
});

describe("negative", () => {
  it("reads no graph status for a member's database, and drops a status this app can't read", async () => {
    await serverDatabase("d_m");
    await serverStatus("p_f1", "d_m");
    expect((await reads().database("d_m"))!.guest).toBeUndefined();
    expect(graphStatusOf({ id: "p", state: "lost", effectiveVersion: 1, dateTarget: 0 })).toBeUndefined();
    expect(graphStatusOf({ id: "p", state: null, effectiveVersion: 1, dateTarget: 0 })).toBeUndefined();
    expect(graphStatusOf({ id: "p", state: "ok", effectiveVersion: 0, dateTarget: 0 })).toBeUndefined();
    expect(graphStatusOf({ id: "p", state: "ok", effectiveVersion: 1.5, dateTarget: 0 })).toBeUndefined();
    expect(graphStatusOf({ id: "p", state: "ok", effectiveVersion: null, dateTarget: 0 })).toBeUndefined();
  });

  it("reads no database from a guest's row for a plain page, a trashed database, or another workspace's", async () => {
    await guestRow("p_g", { kind: "page" });
    await guestRow("d_t", { trashed_at: "2026-12-10T00:00:00.000Z" });
    await serverPage("r_t", { kind: "row", parent_id: "d_t" });
    await guestRow("d_w2", { workspace_id: "w_2" });
    expect(await reads().database("p_g")).toBeNull();
    expect(await reads().rowPage("r_t")).toBeNull();
    await expect(writes().addRow("p_g")).rejects.toThrow("This database isn't on this device.");
    expect((await reads().databases("w_1", "workspace")).map((d) => d.id)).toEqual([]);
    expect((await reads().databases("w_2", "private")).map((d) => d.id)).toEqual([]);
    expect(await queued()).toEqual([]);
  });

  it("refuses writes to a database, row or property the device doesn't hold, and queues nothing", async () => {
    await serverDatabase();
    await serverPage("p_plain");
    await expect(writes().addRow("d_none")).rejects.toThrow("This database isn't on this device.");
    await expect(writes().addRow("p_plain")).rejects.toThrow("This database isn't on this device.");
    await expect(writes().addProperty("d_none", "X", "text")).rejects.toThrow("This database isn't on this device.");
    await expect(writes().setCells("r_none", { p_text0000000000000000000: "x" })).rejects.toThrow("This row isn't on this device.");
    await expect(writes().setCells("p_plain", { p_text0000000000000000000: "x" })).rejects.toThrow("This row isn't on this device.");
    const row = await writes().addRow("d_1");
    await queued();
    await expect(writes().setCells(row, { p_text0000000000000000000: "x" }, { p_text0000000000000000000: ["x"] })).rejects.toThrow("Only a select has options.");
    await expect(writes().setCells(row, { p_gone: "x" }, { p_gone: ["x"] })).rejects.toThrow("This property isn't on this device.");
    expect(await queued()).toEqual([]);
  });

  it("reads nothing for a database or row the device doesn't hold, a plain page, or a trashed one", async () => {
    await serverPage("p_plain");
    await serverPage("d_t", { kind: "database", trashed_at: "2026-12-10T00:00:00.000Z" });
    await serverPage("r_t", { kind: "row", parent_id: "d_t" });
    await serverPage("d_1", { kind: "database" });
    await serverPage("r_gone", { kind: "row", parent_id: "d_1", trashed_at: "2026-12-10T00:00:00.000Z" });
    expect(await reads().database("d_none")).toBeNull();
    expect(await reads().database("p_plain")).toBeNull();
    expect(await reads().rowPage("p_plain")).toBeNull();
    expect(await reads().rowPage("r_t")).toBeNull();
    expect(await reads().rowPage("r_gone")).toBeNull();
    expect((await reads().database("d_1"))!.rows).toEqual([]);
  });

  it("leaves out properties and views it can't read, and reads bad cells as none", async () => {
    await serverPage("d_1", { kind: "database" });
    await db.execute("INSERT INTO database_property (id, database_id, position, property) VALUES ('p_bad', 'd_1', 'a0', '{not json'), ('p_new', 'd_1', 'a1', ?)", [
      JSON.stringify({ id: "p_new000000000000000000000", name: "Later", version: 0, deletedAt: null, type: "hologram" }),
    ]);
    await db.execute("INSERT INTO database_view (id, database_id, position, view) VALUES ('v_bad', 'd_1', 'a0', '[]')");
    await serverPage("r_1", { kind: "row", parent_id: "d_1" });
    await db.execute("INSERT INTO row_values (id, database_id, cells, unconverted) VALUES ('r_1', 'd_1', '[1]', 'null')");
    await q.drain();
    const data = (await reads().database("d_1"))!;
    expect(data.properties).toEqual([]);
    expect(data.views).toEqual([]);
    expect(data.rows[0]).toMatchObject({ id: "r_1", cells: {}, unconverted: {} });
  });

  it("says why a property name can't be used", () => {
    expect(nameProblem("", [])).toBe("A property needs a name.");
    expect(nameProblem("   ", [])).toBe("A property needs a name.");
    expect(nameProblem(" Lead", [])).toMatch(/can't start or end with a space/);
    expect(nameProblem("Lead ", [])).toMatch(/can't start or end with a space/);
    expect(nameProblem("a\nb", [])).toMatch(/line breaks/);
    expect(nameProblem("a\u200Bb", [])).toMatch(/invisible/);
    expect(nameProblem("x".repeat(257), [])).toBe("A name can be at most 256 characters.");
    expect(nameProblem("x".repeat(256), [])).toBeNull();
    expect(nameProblem("a[b] {c}", [])).toBeNull();
    expect(nameProblem("Été 🌞", [])).toBeNull();
    expect(nameProblem("Status", ["Status"])).toBe("Another property has this name.");
    expect(nameProblem("Status", ["status"])).toBeNull();
  });
});

describe("edge cases", () => {
  it("reads a guest's database with the server's graph status of it and of the databases it reaches, and no other", async () => {
    await guestRow("d_g", { title: "Shared" });
    await guestRow("d_t", { title: "Also shared" });
    const rel = { id: "p_rel00000000000000000000", name: "Tasks", type: "relation", version: 0, deletedAt: null, targetDatabaseId: "d_t" };
    await db.execute("INSERT INTO database_property (id, database_id, workspace_id, position, property) VALUES (?, 'd_g', 'w_1', 'a0', ?)", [rel.id, JSON.stringify(rel)]);
    await q.drain();
    await serverStatus("p_sum", "d_g", "cycle");
    await serverStatus("p_late", "d_t", "ok", 2, 1);
    await serverStatus("p_bad", "d_g", "strange");
    await serverStatus("p_else", "d_other");
    const data = await reads().database("d_g");
    expect(data!.related.map((d) => d.id)).toEqual(["d_t"]);
    expect(data!.guest).toEqual({
      graphStatus: new Map([
        ["p_sum", { state: "cycle", effectiveVersion: 1, dateTarget: false }],
        ["p_late", { state: "ok", effectiveVersion: 2, dateTarget: true }],
      ]),
    });
    // A guest database with no status yet still reads as a guest's.
    await guestRow("d_new");
    expect((await reads().database("d_new"))!.guest).toEqual({ graphStatus: new Map() });
  });

  it("reads a database the device holds both as a page and as a guest's row once, from the page", async () => {
    await serverPage("d_1", { kind: "database", title: "From page", scope: "private" });
    await guestRow("d_1", { title: "From guest row" });
    expect(await reads().database("d_1")).toMatchObject({ title: "From page", scope: "private" });
    expect((await reads().databases("w_1", "private")).map((d) => [d.id, d.title])).toEqual([["d_1", "From page"]]);
    expect(await reads().databases("w_1", "workspace")).toEqual([]);
  });

  it("queues nothing for a cell edit that changes nothing, or lists no cells", async () => {
    const { text } = await serverDatabase();
    const row = await writes().addRow("d_1");
    await writes().setCells(row, { [text.id]: "same" });
    await queued();
    await writes().setCells(row, { [text.id]: "same" });
    await writes().setCells(row, {});
    expect(await queued()).toEqual([]);
  });

  it("writes a row's values whole when the device holds its page but not its values", async () => {
    const { text } = await serverDatabase();
    await serverPage("r_1", { kind: "row", parent_id: "d_1" });
    await writes().setCells("r_1", { [text.id]: "hello" });
    const [entry, ...rest] = await queued();
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ op: "PUT", table: "row_values", id: "r_1", data: { database_id: "d_1", workspace_id: "w_1" } });
    expect(json(entry!.data["cells"])).toEqual({ [text.id]: "hello" });
  });

  it("drops what a type change set aside for a cell once the cell is written, and keeps the rest", async () => {
    const { text, status } = await serverDatabase();
    await serverPage("r_1", { kind: "row", parent_id: "d_1" });
    const kept = { [text.id]: { property: text, value: "abc" }, [status.id]: { property: status, value: "o_x" } };
    await db.execute("INSERT INTO row_values (id, database_id, cells, unconverted) VALUES ('r_1', 'd_1', '{}', ?)", [JSON.stringify(kept)]);
    await q.drain();
    expect((await reads().database("d_1"))!.rows[0]!.unconverted).toEqual(kept);
    await writes().setCells("r_1", { [text.id]: "new" });
    expect((await reads().database("d_1"))!.rows[0]!.unconverted).toEqual({ [status.id]: kept[status.id] });
  });

  it("reuses an option with the name already, adds only the missing ones of a multi-select, and keeps ids as they are", async () => {
    await serverPage("d_1", { kind: "database" });
    const tags = { ...newProperty("p_tags000000000000000000000", "Tags", "multiSelect"), options: [{ id: "o_a", name: "A" }] } as Property;
    await db.execute("INSERT INTO database_property (id, database_id, position, property) VALUES (?, 'd_1', 'a0', ?)", [tags.id, JSON.stringify(tags)]);
    const row = await writes().addRow("d_1");
    await queued();
    await writes().setCells(row, { [tags.id]: ["A", "B", "o_a"] }, { [tags.id]: ["A", "B"] });
    const data = (await reads().database("d_1"))!;
    const now = data.properties[0]!.property as Extract<Property, { options: unknown }>;
    expect(now.options.map((o) => o.name)).toEqual(["A", "B"]);
    expect(data.rows[0]!.cells).toEqual({ [tags.id]: ["o_a", now.options[1]!.id, "o_a"] });
    // Every name already an option: the property isn't written again.
    await queued();
    await writes().setCells(row, { [tags.id]: ["A"] }, { [tags.id]: ["A"], [tags.id + "x"]: [] });
    expect((await queued()).map((e) => e.table)).toEqual(["row_values"]);
  });

  it("swaps nothing for one property with itself, or one the device doesn't hold", async () => {
    const { text } = await serverDatabase();
    await writes().swap(text.id, text.id);
    await writes().swap(text.id, "p_none");
    expect(await queued()).toEqual([]);
  });

  it("makes a database inside a Private page in Private, and one at the top where it is asked", async () => {
    await serverPage("p_mine", { scope: "private" });
    const inside = await writes().create("w_1", "p_mine");
    const top = await writes().create("w_1", null, "private");
    const pages = (await queued()).filter((e) => e.table === "page");
    expect(pages.map((e) => [e.id, e.data["scope"], e.data["parent_id"]])).toEqual([
      [inside, "private", "p_mine"],
      [top, "private", undefined],
    ]);
  });

  it("names properties with the first free name, and makes each type with what it needs", () => {
    expect(freeName([])).toBe("Property");
    expect(freeName(["Property", "Property 2"])).toBe("Property 3");
    expect(freeName(["Property 2"])).toBe("Property");
    expect(freeName(["Due"], "Due")).toBe("Due 2");
    for (const type of PICKABLE_TYPES) expect(newProperty("p_x", "X", type).type).toBe(type);
    expect(newProperty("p_x", "X", "number")).toMatchObject({ format: "plain" });
    expect(newProperty("p_x", "X", "multiSelect")).toMatchObject({ options: [] });
  });

  it("keeps a select's options through a type change to a multi-select and back, and none for text", () => {
    const select = { ...newProperty("p_s", "S", "select"), options: [{ id: "o_1", name: "One" }], version: 3, deletedAt: null } as Property;
    const multi = retyped(select, "multiSelect");
    expect(multi).toEqual({ id: "p_s", name: "S", version: 4, deletedAt: null, type: "multiSelect", options: [{ id: "o_1", name: "One" }] });
    expect(retyped(multi, "select")).toMatchObject({ type: "select", options: [{ id: "o_1", name: "One" }], version: 5 });
    expect(retyped(select, "text")).toEqual({ id: "p_s", name: "S", version: 4, deletedAt: null, type: "text" });
    expect(retyped(newProperty("p_t", "T", "text"), "select")).toMatchObject({ options: [] });
  });

  it("reads JSON objects only, and replaces names by the ids options were given", () => {
    expect(objectOf('{"a":1}', {})).toEqual({ a: 1 });
    for (const bad of [null, 5, "", "[]", "null", "1", "{", '"s"']) expect(objectOf(bad, { none: true })).toEqual({ none: true });
    const made = new Map([["New", "o_new"]]);
    expect(withOptions("New", made)).toBe("o_new");
    expect(withOptions("o_old", made)).toBe("o_old");
    expect(withOptions(["New", "o_old", 3], made)).toEqual(["o_new", "o_old", 3]);
    expect(withOptions(true, made)).toBe(true);
  });

  it("makes property ids of the shape the schema requires, from 18 random bytes", () => {
    const id = randomPropertyId((b) => b.fill(255));
    expect(id).toBe(`p_${"_".repeat(24)}`);
    expect(randomPropertyId()).toMatch(/^p_[A-Za-z0-9_-]{24}$/);
    expect(randomPropertyId()).not.toBe(randomPropertyId());
    expect(JSON.parse(cellMetadata("o_1", 5, ["p_a", "p_b"]))).toEqual({ opId: "o_1", createdAt: 5, props: ["p_a", "p_b"] });
  });
});

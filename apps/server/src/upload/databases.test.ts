import type { Role } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import { titlePropertyId } from "@workspace/schema/title";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { MAX_PROPS, MAX_ROWS, MAX_VIEWS, mirrorId } from "./databases.ts";
import { BadRequest, parseUpload } from "./parse.ts";

/**
 * Writes to databases through the upload endpoint (docs/design/m3-databases.md, "Writes"; decision 0046; M3 PR 2):
 * pages of kind database and row, then each table's checks, two-way relations, formula revisions and type changes.
 * Each test makes its own workspace, so tests don't see each other's rows.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const pid = (name: string) => `p_${`${name}_${++n}`.padEnd(22, "_")}`;
const NOW = Date.UTC(2026, 11, 10, 12);

async function person(ws: string | null, role: Role = "member"): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  if (ws !== null) await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  return user;
}

type Table = "page" | "database_property" | "formula_definition" | "database_view" | "row_values" | "relation_edge" | "property_conflicts";
type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: Table; id: string; data?: Record<string, unknown>; opId?: string; meta?: Record<string, unknown> };
let opCount = 0;
const raw = (o: RawOp) => ({
  op: o.op,
  table: o.table,
  id: o.id,
  ...(o.data === undefined ? {} : { data: o.data }),
  metadata: JSON.stringify({ opId: o.opId ?? `op_${++opCount}`, createdAt: NOW - 1000, ...o.meta }),
});
async function upload(actor: string, ops: RawOp[], install = "i1"): Promise<Result[]> {
  return (await applyUpload(pool, actor, parseUpload({ installId: install, ops: ops.map(raw) }), { now: NOW })).results;
}
const statuses = (results: Result[]) => results.map((r) => r.status);

// Operations as a device writes them.
const newPage = (pageId: string, ws: string, kind: "database" | "row" | "page", parent: string | null = null, scope = "workspace"): RawOp => ({
  op: "PUT",
  table: "page",
  id: pageId,
  data: { workspace_id: ws, parent_id: parent, sort_key: "a", title: pageId, kind, scope },
});
const prop = (p: string, type: string, extra: Record<string, unknown> = {}) => ({ id: p, name: `Name ${p.slice(2, 10)}`, version: 0, deletedAt: null as string | null, type, ...extra });
const newProp = (database: string, property: ReturnType<typeof prop>): RawOp => ({
  op: "PUT",
  table: "database_property",
  id: property.id,
  data: { database_id: database, position: "a", property: JSON.stringify(property) },
});
const setProp = (property: ReturnType<typeof prop>): RawOp => ({ op: "PATCH", table: "database_property", id: property.id, data: { property: JSON.stringify(property) } });
const newRow = (row: string, database: string, cells: Record<string, unknown> = {}): RawOp => ({
  op: "PUT",
  table: "row_values",
  id: row,
  data: { database_id: database, cells: JSON.stringify(cells) },
});
const setCells = (row: string, cells: Record<string, unknown>, props = Object.keys(cells)): RawOp => ({
  op: "PATCH",
  table: "row_values",
  id: row,
  data: { cells: JSON.stringify(cells) },
  meta: { props },
});
const link = (edge: string, property: string, from: string, to: string): RawOp => ({ op: "PUT", table: "relation_edge", id: edge, data: { property_id: property, from_row: from, to_row: to } });

type Db = { ws: string; owner: string; database: string; text: string; num: string; sel: string; rows: string[] };
/** A workspace with an owner, a database of text, number and select properties, and `rows` rows, all through uploads. */
async function setup(rows = 2): Promise<Db> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  const owner = await person(ws, "owner");
  const database = id("db");
  const [text, num, sel] = [pid("text"), pid("num"), pid("sel")];
  const rowIds = Array.from({ length: rows }, () => id("r"));
  const result = await upload(owner, [
    newPage(database, ws, "database"),
    newProp(database, prop(text, "text")),
    newProp(database, prop(num, "number", { format: "plain" })),
    newProp(database, prop(sel, "select", { options: [{ id: "o_a", name: "A" }, { id: "o_b", name: "B" }] })),
    ...rowIds.flatMap((r) => [newPage(r, ws, "row", database), newRow(r, database)]),
  ]);
  expect(new Set(statuses(result))).toEqual(new Set(["applied"]));
  return { ws, owner, database, text, num, sel, rows: rowIds };
}
const cellsOf = async (row: string) =>
  (await pool.query<{ cells: Record<string, unknown>; unconverted: Record<string, unknown> }>("SELECT cells, unconverted FROM app.row_values WHERE id = $1", [row])).rows[0];
const edges = async (database: string) =>
  (await pool.query<{ id: string; from_row: string; to_row: string }>("SELECT id, from_row, to_row FROM app.relation_edge WHERE database_id = $1 ORDER BY id", [database])).rows;

describe("positive", () => {
  it("lets a guest with an edit share change the database: cells, rows, properties, views and links", async () => {
    const d = await setup();
    const guest = await person(d.ws, "guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'edit')", [d.database, guest]);
    const [r3, rel, view] = [id("r"), pid("rel"), id("v")];
    const results = await upload(guest, [
      setCells(d.rows[0]!, { [d.text]: "from a guest" }),
      newPage(r3, d.ws, "row", d.database),
      newRow(r3, d.database, { [d.num]: 3 }),
      newProp(d.database, prop(rel, "relation", { targetDatabaseId: d.database })),
      link(id("e"), rel, d.rows[0]!, r3),
      { op: "PUT", table: "database_view", id: view, data: { database_id: d.database, position: "b", view: JSON.stringify({ id: view, databaseId: d.database, name: "Mine", type: "table" }) } },
    ]);
    expect(statuses(results)).toEqual(["applied", "applied", "applied", "applied", "applied", "applied"]);
    expect((await cellsOf(d.rows[0]!))!.cells).toEqual({ [d.text]: "from a guest" });
    expect((await edges(d.database)).map((e) => [e.from_row, e.to_row])).toEqual([[d.rows[0]!, r3]]);
  });

  it("makes a database, its properties and rows in one upload, pages first, and the tables copy its workspace", async () => {
    const d = await setup();
    const { rows } = await pool.query("SELECT kind, count(*)::int AS n FROM app.page WHERE workspace_id = $1 GROUP BY kind ORDER BY kind", [d.ws]);
    expect(rows).toEqual([
      { kind: "database", n: 1 },
      { kind: "row", n: 2 },
    ]);
    expect((await pool.query("SELECT DISTINCT workspace_id, scope FROM app.row_values WHERE database_id = $1", [d.database])).rows).toEqual([{ workspace_id: d.ws, scope: "workspace" }]);
  });

  it("applies only the cells an edit lists, so two people's edits to one row both survive", async () => {
    const d = await setup();
    const member = await person(d.ws);
    const [r] = d.rows;
    // Each device sends the whole object as it saw it; only the listed property counts.
    expect(statuses(await upload(d.owner, [setCells(r!, { [d.text]: "owner's", [d.num]: 1 }, [d.text])], "i_owner"))).toEqual(["applied"]);
    expect(statuses(await upload(member, [setCells(r!, { [d.text]: "stale", [d.num]: 2 }, [d.num])], "i_member"))).toEqual(["applied"]);
    expect((await cellsOf(r!))!.cells).toEqual({ [d.text]: "owner's", [d.num]: 2 });
    expect(statuses(await upload(member, [setCells(r!, { [d.num]: null }, [d.num])]))).toEqual(["applied"]);
    expect((await cellsOf(r!))!.cells).toEqual({ [d.text]: "owner's" });
  });

  it("writes a formula's definition at rev 0, advances it, and keeps a losing source for its author", async () => {
    const d = await setup();
    const f = pid("f");
    const made = await upload(d.owner, [
      newProp(d.database, prop(f, "formula")),
      { op: "PUT", table: "formula_definition", id: f, data: { database_id: d.database, language_version: 1, source: "1", rev: 0 } },
    ]);
    expect(made.map((r) => [r.status, r.rev])).toEqual([
      ["applied", undefined],
      ["applied", 0],
    ]);
    const edit = (source: string, meta: Record<string, unknown>, opId?: string): RawOp => ({ op: "PATCH", table: "formula_definition", id: f, data: { source }, meta, ...(opId ? { opId } : {}) });
    // Two edits queued on one device: the second continues the first's chain.
    const chain = await upload(d.owner, [edit("2", { baseRev: 0 }, "op_chain_1"), edit("3", { afterOpId: "op_chain_1" })]);
    expect(chain.map((r) => [r.status, r.rev])).toEqual([
      ["applied", 1],
      ["applied", 2],
    ]);
    // Someone else, still at rev 1, loses; their source is kept for them alone.
    const other = await person(d.ws);
    const lost = await upload(other, [edit("4", { baseRev: 1 })], "i_other");
    expect(lost.map((r) => [r.status, r.rev])).toEqual([["conflict", 2]]);
    const { rows } = await pool.query("SELECT id, author_id, source, base_rev FROM app.property_conflicts WHERE property_id = $1", [f]);
    expect(rows).toEqual([{ id: `i_other:${lost[0]!.opId}`, author_id: other, source: "4", base_rev: 1 }]);
    expect((await pool.query("SELECT source, rev FROM app.formula_definition WHERE id = $1", [f])).rows).toEqual([{ source: "3", rev: 2 }]);
    // Its author dismisses it.
    expect(statuses(await upload(other, [{ op: "DELETE", table: "property_conflicts", id: rows[0].id }]))).toEqual(["applied"]);
  });

  it("takes a formula reading its rows' names by the database's title id, but not another database's", async () => {
    const d = await setup();
    const f = pid("named");
    const elsewhere = titlePropertyId("d_elsewhere");
    const made = await upload(d.owner, [
      newProp(d.database, prop(f, "formula")),
      { op: "PUT", table: "formula_definition", id: f, data: { database_id: d.database, language_version: 1, source: `[#${titlePropertyId(d.database)}] & "!"`, rev: 0 } },
      { op: "PATCH", table: "formula_definition", id: f, data: { source: `[#${elsewhere}]` }, meta: { baseRev: 0 } },
    ]);
    expect(made.map((r) => r.status)).toEqual(["applied", "applied", "rejected:invalid"]);
    expect(made[2]!.reason).toMatch(/formula: unknown-id/);
  });

  it("writes a two-way relation's mirror with each edge, and removes it with the edge, from either side", async () => {
    const d = await setup();
    const other = id("db");
    const [there, back] = [pid("there"), pid("back")];
    const target = id("r");
    expect(
      statuses(
        await upload(d.owner, [
          newPage(other, d.ws, "database"),
          newProp(d.database, prop(there, "relation", { targetDatabaseId: other, backlinkPropertyId: back })),
          newProp(other, prop(back, "relation", { targetDatabaseId: d.database, backlinkPropertyId: there })),
          newPage(target, d.ws, "row", other),
          link("e_1", there, d.rows[0]!, target),
        ]),
      ),
    ).toEqual(["applied", "applied", "applied", "applied", "applied"]);
    expect(await edges(d.database)).toEqual([{ id: "e_1", from_row: d.rows[0], to_row: target }]);
    expect(await edges(other)).toEqual([{ id: mirrorId("e_1"), from_row: target, to_row: d.rows[0] }]);
    // Removing the mirror from its own side removes the original too.
    expect(statuses(await upload(d.owner, [{ op: "DELETE", table: "relation_edge", id: mirrorId("e_1") }]))).toEqual(["applied"]);
    expect([...(await edges(d.database)), ...(await edges(other))]).toEqual([]);
  });

  it("converts every row's cells when a property changes type, and brings set-aside values back when it changes back", async () => {
    const d = await setup(3);
    const [a, b, c] = d.rows;
    await upload(d.owner, [setCells(a!, { [d.text]: "42" }), setCells(b!, { [d.text]: "forty" }), setCells(c!, { [d.num]: 7 })]);
    expect(statuses(await upload(d.owner, [setProp(prop(d.text, "number", { format: "plain" }))]))).toEqual(["applied"]);
    expect(await cellsOf(a!)).toEqual({ cells: { [d.text]: 42 }, unconverted: {} });
    expect((await cellsOf(b!))!.cells).toEqual({});
    expect((await cellsOf(b!))!.unconverted[d.text]).toMatchObject({ value: "forty", property: { type: "text" } });
    expect(await cellsOf(c!)).toEqual({ cells: { [d.num]: 7 }, unconverted: {} });
    expect(statuses(await upload(d.owner, [setProp(prop(d.text, "text"))]))).toEqual(["applied"]);
    expect(await cellsOf(a!)).toEqual({ cells: { [d.text]: "42" }, unconverted: {} });
    expect(await cellsOf(b!)).toEqual({ cells: { [d.text]: "forty" }, unconverted: {} });
  });

  it("adds, changes and removes a view, and a board grouped by a select", async () => {
    const d = await setup();
    const v = { id: "v_1", databaseId: d.database, name: "Board", type: "board", filters: [], sorts: [{ propertyId: d.num, direction: "asc" }], groupByPropertyId: d.sel };
    const ops: RawOp[] = [
      { op: "PUT", table: "database_view", id: "v_1", data: { database_id: d.database, position: "a", view: JSON.stringify(v) } },
      { op: "PATCH", table: "database_view", id: "v_1", data: { view: JSON.stringify({ ...v, name: "Renamed" }), position: "b" } },
    ];
    expect(statuses(await upload(d.owner, ops))).toEqual(["applied", "applied"]);
    expect((await pool.query("SELECT position, view->>'name' AS name FROM app.database_view WHERE id = 'v_1'")).rows).toEqual([{ position: "b", name: "Renamed" }]);
    expect(statuses(await upload(d.owner, [{ op: "DELETE", table: "database_view", id: "v_1" }]))).toEqual(["applied"]);
  });

  it("keeps a view's filters and sorts on the row's name, and the properties it hides (M3 PR 4)", async () => {
    const d = await setup();
    const v = {
      id: "v_named",
      databaseId: d.database,
      name: "By name",
      type: "table",
      filters: [{ propertyId: "title", operator: "contains", value: "plan" }],
      sorts: [{ propertyId: "title", direction: "desc" }],
      hiddenPropertyIds: [d.num, d.text],
    };
    expect(statuses(await upload(d.owner, [{ op: "PUT", table: "database_view", id: "v_named", data: { database_id: d.database, position: "a", view: JSON.stringify(v) } }]))).toEqual(["applied"]);
    const stored = (await pool.query<{ view: typeof v }>("SELECT view FROM app.database_view WHERE id = 'v_named'")).rows[0]!.view;
    expect(stored).toEqual(v);
  });
});

describe("negative", () => {
  it("tells strangers and other members' Private databases apart from nothing, and refuses a guest who may only view", async () => {
    const d = await setup();
    const stranger = await person(null);
    const guest = await person(d.ws, "guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [d.database, guest]);
    const member = await person(d.ws);
    const mine = id("db");
    expect(statuses(await upload(member, [newPage(mine, d.ws, "database", null, "private")]))).toEqual(["applied"]);
    const write = setCells(d.rows[0]!, { [d.text]: "x" });
    expect(statuses(await upload(stranger, [write]))).toEqual(["rejected:not_found"]);
    expect(statuses(await upload(guest, [write]))).toEqual(["rejected:forbidden"]);
    expect(statuses(await upload(d.owner, [newProp(mine, prop(pid("p"), "text"))]))).toEqual(["rejected:not_found"]);
    expect((await cellsOf(d.rows[0]!))!.cells).toEqual({});
  });

  it("keeps a guest to the databases they can see: no relation to another, no link to its rows, and no unlinking one", async () => {
    const d = await setup();
    const guest = await person(d.ws, "guest");
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'edit')", [d.database, guest]);
    const [other, otherRow, rel, edge] = [id("db"), id("r"), pid("rel"), id("e")];
    expect(
      statuses(
        await upload(d.owner, [
          newPage(other, d.ws, "database"),
          newPage(otherRow, d.ws, "row", other),
          newRow(otherRow, other),
          newProp(d.database, prop(rel, "relation", { targetDatabaseId: other })),
          link(edge, rel, d.rows[0]!, otherRow),
        ]),
      ),
    ).toEqual(["applied", "applied", "applied", "applied", "applied"]);
    const results = await upload(guest, [
      newProp(d.database, prop(pid("rel2"), "relation", { targetDatabaseId: other })),
      link(id("e"), rel, d.rows[1]!, otherRow),
      { op: "DELETE", table: "relation_edge", id: edge, data: {} },
    ]);
    expect(statuses(results)).toEqual(["rejected:not_found", "rejected:not_found", "rejected:not_found"]);
    expect(results.map((r) => r.reason)).toEqual([`database ${other} not found`, `row ${otherRow} not found`, `edge ${edge} not found`]);
    expect((await edges(d.database)).map((e) => e.id)).toEqual([edge]);
  });

  it("refuses values of the wrong type, and names the property", async () => {
    const d = await setup();
    const r = d.rows[0]!;
    const results = await upload(d.owner, [setCells(r, { [d.num]: "1" }), setCells(r, { [d.sel]: "o_none" }), setCells(r, { p_unknown_property_xxxxx: 1 })]);
    expect(statuses(results)).toEqual(["rejected:invalid", "rejected:invalid", "rejected:invalid"]);
    expect(results[0]!.reason).toMatch(/: a finite number expected$/);
    expect(results[2]!.reason).toBe("no such property");
    expect(statuses(await upload(d.owner, [newRow(id("r"), d.database)]))).toEqual(["rejected:not_found"]);
  });

  it("refuses an edit without its property list, and metadata on the wrong operation", async () => {
    const d = await setup();
    expect(statuses(await upload(d.owner, [{ op: "PATCH", table: "row_values", id: d.rows[0]!, data: { cells: "{}" } }]))).toEqual(["rejected:invalid"]);
    expect(() => parseUpload({ installId: "i", ops: [raw({ ...newRow("r", "d"), meta: { props: ["p"] } })] })).toThrow(BadRequest);
    expect(() => parseUpload({ installId: "i", ops: [raw({ ...setProp(prop(d.text, "text")), meta: { baseRev: 0 } })] })).toThrow(BadRequest);
    expect(() => parseUpload({ installId: "i", ops: [raw({ ...setCells("r", {}), meta: { props: [] } })] })).toThrow(/props/);
  });

  it("refuses changes the database can't take: deletes, type changes to computed types, rows in the wrong place", async () => {
    const d = await setup();
    const elsewhere = id("db");
    await upload(d.owner, [newPage(elsewhere, d.ws, "database")]);
    const results = await upload(d.owner, [
      { op: "DELETE", table: "database_property", id: d.num },
      setProp(prop(d.text, "formula")),
      { op: "DELETE", table: "row_values", id: d.rows[0]! },
      { op: "PUT", table: "formula_definition", id: d.sel, data: { database_id: d.database, rev: 3 } },
      newProp(d.database, { ...prop(pid("dup"), "text"), name: " " }),
      { op: "PATCH", table: "relation_edge", id: "e_x", data: {} },
    ]);
    expect(statuses(results)).toEqual(["rejected:invalid", "rejected:invalid", "rejected:invalid", "rejected:invalid", "rejected:invalid", "rejected:invalid"]);
    const r = id("r");
    expect(statuses(await upload(d.owner, [newPage(r, d.ws, "row", d.database), newRow(r, elsewhere)]))).toEqual(["applied", "rejected:invalid"]);
  });

  it("refuses edges to another database's rows, across sections, and twice", async () => {
    const d = await setup();
    const [other, priv] = [id("db"), id("db")];
    const [rel, toPriv] = [pid("rel"), pid("priv")];
    const t = id("r");
    await upload(d.owner, [
      newPage(other, d.ws, "database"),
      newPage(priv, d.ws, "database", null, "private"),
      newProp(d.database, prop(rel, "relation", { targetDatabaseId: other })),
      newPage(t, d.ws, "row", other),
    ]);
    expect(statuses(await upload(d.owner, [newProp(d.database, prop(toPriv, "relation", { targetDatabaseId: priv }))]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(d.owner, [link(id("e"), rel, d.rows[0]!, d.rows[1]!)]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(d.owner, [link(id("e"), rel, d.rows[0]!, t)]))).toEqual(["applied"]);
    expect(statuses(await upload(d.owner, [link(id("e"), rel, d.rows[0]!, t)]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(d.owner, [link(id("e"), d.text, d.rows[0]!, t)]))).toEqual(["rejected:not_found"]);
    expect(statuses(await upload(d.owner, [{ op: "DELETE", table: "relation_edge", id: "e_none" }]))).toEqual(["rejected:not_found"]);
  });

  it("lets nobody but its author dismiss a conflict, and refuses writing one", async () => {
    const d = await setup();
    const other = await person(d.ws);
    await pool.query(
      "INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev) VALUES ('i:o', $1, $2, $3, '1', 1, 0)",
      [d.ws, d.text, d.owner],
    );
    expect(statuses(await upload(other, [{ op: "DELETE", table: "property_conflicts", id: "i:o" }]))).toEqual(["rejected:not_found"]);
    expect(statuses(await upload(d.owner, [{ op: "PUT", table: "property_conflicts", id: "i:p", data: {} }]))).toEqual(["rejected:invalid"]);
  });

  it("refuses each malformed write with its reason, one upload at a time", async () => {
    const d = await setup();
    const [other, relTo] = [id("db"), id("db")];
    const [f, rel, oneWay, wrongBack, notRel] = [pid("f"), pid("rel"), pid("oneway"), pid("wrongback"), pid("notrel")];
    const [t, trashedRow] = [id("r"), id("r")];
    const v = (extra: Record<string, unknown> = {}) => JSON.stringify({ id: "v_bad", databaseId: d.database, name: "V", type: "table", ...extra });
    expect(
      statuses(
        await upload(d.owner, [
          newPage(other, d.ws, "database"),
          newPage(relTo, d.ws, "database"),
          newPage(t, d.ws, "row", other),
          newPage(trashedRow, d.ws, "row", other),
          { op: "PATCH", table: "page", id: trashedRow, data: { trashed_at: "2026-12-10T00:00:00Z" } },
          newProp(d.database, prop(f, "formula")),
          newProp(d.database, prop(rel, "relation", { targetDatabaseId: other, backlinkPropertyId: wrongBack })),
          newProp(other, prop(wrongBack, "relation", { targetDatabaseId: relTo })),
          newProp(d.database, prop(oneWay, "relation", { targetDatabaseId: other, backlinkPropertyId: notRel })),
          newProp(other, prop(notRel, "text")),
          { op: "PUT", table: "formula_definition", id: f, data: { database_id: d.database, source: "1", rev: 0 } },
          { op: "PUT", table: "database_view", id: "v_taken", data: { database_id: d.database, position: "a", view: v({ id: "v_taken" }) } },
        ]),
      ).every((x) => x === "applied"),
    ).toBe(true);
    const r = d.rows[0]!;
    const cases: Array<[RawOp, string, RegExp]> = [
      [{ ...newProp(d.database, prop(pid("x"), "text")), data: { database_id: d.database, position: "a", property: "{", extra: 1 } }, "rejected:invalid", /column extra/],
      [{ ...newProp(d.database, prop(pid("x"), "text")), data: { database_id: d.database, position: "a", property: "{" } }, "rejected:invalid", /property must be JSON/],
      [{ ...newProp(d.database, prop(pid("x"), "text")), data: { database_id: d.database, position: "", property: JSON.stringify(prop(pid("y"), "text")) } }, "rejected:invalid", /id is its row's/],
      [{ op: "PUT", table: "database_property", id: pid("pos"), data: { database_id: d.database, position: "", property: "5" } }, "rejected:invalid", /not a property/],
      [newProp(d.database, { ...prop(d.text, "text") }), "rejected:invalid", /already exists/],
      [newProp(d.database, { ...prop(pid("gone"), "text"), deletedAt: "2026-12-10T00:00:00.000Z" }), "rejected:invalid", /can't start deleted/],
      [{ ...newProp(d.database, prop(pid("ws"), "text")), data: { database_id: d.database, workspace_id: "w_elsewhere", position: "a", property: JSON.stringify(prop(pid("ws2"), "text")) } }, "rejected:invalid", /in its workspace|id is its row's/],
      [{ op: "PUT", table: "database_property", id: pid("pw"), data: { database_id: d.database, workspace_id: "w_elsewhere", position: "a", property: "{}" } }, "rejected:invalid", /in its workspace/],
      [newProp(d.database, prop(pid("badpos"), "text")), "applied", /^$/],
      [{ ...newProp(d.database, prop(pid("nopos"), "text")), data: { database_id: d.database, position: 5, property: JSON.stringify(prop(pid("nopos2"), "text")) } }, "rejected:invalid", /id is its row's|position/],
      [newProp(d.database, prop(pid("nowhere"), "relation", { targetDatabaseId: "db_none" })), "rejected:not_found", /database db_none/],
      [newProp(d.database, prop(pid("torow"), "relation", { targetDatabaseId: t })), "rejected:not_found", /not found/],
      [{ op: "PATCH", table: "database_property", id: d.text, data: { database_id: other } }, "rejected:invalid", /column database_id can't be written/],
      [setProp(prop(rel, "relation", { targetDatabaseId: relTo })), "rejected:invalid", /keeps its target/],
      [{ op: "PATCH", table: "database_property", id: d.text, data: { position: "" } }, "rejected:invalid", /position/],
      [{ op: "PATCH", table: "database_property", id: pid("missing"), data: { position: "b" } }, "rejected:not_found", /not found/],
      [{ op: "DELETE", table: "formula_definition", id: f }, "rejected:invalid", /goes with its property/],
      [{ op: "PUT", table: "formula_definition", id: f, data: { database_id: d.database, source: "", rev: 0 } }, "rejected:invalid", /already exists/],
      [{ op: "PUT", table: "formula_definition", id: d.num, data: { database_id: d.database, source: "", rev: 0 } }, "rejected:not_found", /formula property/],
      [{ op: "PUT", table: "formula_definition", id: pid("nf"), data: { database_id: d.database, source: 1 } }, "rejected:not_found", /formula property/],
      [{ op: "PATCH", table: "formula_definition", id: f, data: { source: "2" } }, "rejected:invalid", /baseRev or afterOpId/],
      [{ op: "PATCH", table: "formula_definition", id: f, data: { language_version: 1.5 }, meta: { baseRev: 0 } }, "rejected:invalid", /source and a language version/],
      [{ op: "PATCH", table: "formula_definition", id: f, data: { source: "2" }, meta: { afterOpId: "op_never" } }, "skipped:dependency", /^$/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: "{}" } }, "rejected:invalid", /not a view/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: v({ id: "v_other" }) } }, "rejected:invalid", /id and database/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: v({ sorts: [{ propertyId: pid("zz"), direction: "asc" }] }) } }, "rejected:invalid", /doesn't have/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: v({ type: "board", groupByPropertyId: d.text }) } }, "rejected:invalid", /groups by a select/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: v({ hiddenPropertyIds: [pid("zz")] }) } }, "rejected:invalid", /doesn't have/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: v({ hiddenPropertyIds: ["title"] }) } }, "rejected:invalid", /not a view/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: v({ type: "board", groupByPropertyId: "title" }) } }, "rejected:invalid", /not a view/],
      [{ op: "PUT", table: "database_view", id: "v_bad", data: { database_id: d.database, position: "a", view: v({ sorts: Array.from({ length: 21 }, () => ({ propertyId: "title", direction: "asc" })) }) } }, "rejected:invalid", /not a view/],
      [{ op: "PUT", table: "database_view", id: "v_taken", data: { database_id: d.database, position: "a", view: v({ id: "v_taken" }) } }, "rejected:invalid", /already exists/],
      [{ op: "PATCH", table: "database_view", id: "v_taken", data: { view: v({ id: "v_taken", name: " " }) } }, "rejected:invalid", /not a view/],
      [{ op: "PATCH", table: "row_values", id: r, data: { cells: "[]" }, meta: { props: [d.text] } }, "rejected:invalid", /cells must be an object/],
      [{ op: "PATCH", table: "row_values", id: r, data: { unconverted: "{}" }, meta: { props: [d.text] } }, "rejected:invalid", /sends the row's cells/],
      [newRow(r, d.database), "rejected:invalid", /already has values/],
      [newRow(t, other, { [pid("nope")]: 1 }), "rejected:invalid", /no such property/],
      [setCells(trashedRow, { [d.text]: "x" }), "rejected:not_found|rejected:invalid", /restore the row|not found/],
      [{ op: "PUT", table: "relation_edge", id: id("e"), data: { property_id: rel, from_row: r, to_row: 5 } }, "rejected:invalid", /joins two rows/],
      [{ op: "PUT", table: "relation_edge", id: id("e"), data: { property_id: rel, from_row: r, to_row: "r_none" } }, "rejected:not_found", /row r_none/],
      [{ op: "PUT", table: "relation_edge", id: id("e"), data: { property_id: rel, from_row: r, to_row: trashedRow } }, "rejected:invalid", /in the trash/],
      [{ op: "PUT", table: "relation_edge", id: id("e"), data: { property_id: rel, from_row: t, to_row: r, database_id: other } }, "rejected:invalid", /first row's database/],
      [{ op: "PUT", table: "relation_edge", id: "e_dup", data: { property_id: oneWay, from_row: r, to_row: t } }, "applied", /^$/],
      [{ op: "PUT", table: "relation_edge", id: "e_dup", data: { property_id: rel, from_row: r, to_row: t } }, "rejected:invalid", /already exists/],
    ];
    const wrong: string[] = [];
    for (const [i, [op, status, reason]] of cases.entries()) {
      const [result] = await upload(d.owner, [op]);
      if (!new RegExp(`^(${status})$`).test(result!.status) || !reason.test(result!.reason ?? "")) wrong.push(`case ${i}: ${result!.status} ${result!.reason ?? ""}`);
    }
    expect(wrong).toEqual([]);
    // Neither one-way relation wrote a mirror: one names a property on the wrong database, the other a text property.
    expect(await edges(other)).toEqual([]);
    // A guest with no share on the database doesn't know it exists.
    const guest = await person(d.ws, "guest");
    expect(statuses(await upload(guest, [newRow(r, d.database)]))).toEqual(["rejected:not_found"]);
  }, 60_000);

  it("removes an edge whose relation was deleted, without its mirror", async () => {
    const d = await setup();
    const [there, back] = [pid("there"), pid("back")];
    const [other, target] = [id("db"), id("r")];
    await upload(d.owner, [
      newPage(other, d.ws, "database"),
      newProp(d.database, prop(there, "relation", { targetDatabaseId: other, backlinkPropertyId: back })),
      newProp(other, prop(back, "relation", { targetDatabaseId: d.database, backlinkPropertyId: there })),
      newPage(target, d.ws, "row", other),
      link("e_del", there, d.rows[0]!, target),
      setProp({ ...prop(there, "relation", { targetDatabaseId: other, backlinkPropertyId: back }), deletedAt: "2026-12-10T00:00:00.000Z" }),
    ]);
    expect(statuses(await upload(d.owner, [{ op: "DELETE", table: "relation_edge", id: "e_del" }]))).toEqual(["applied"]);
    expect(await edges(d.database)).toEqual([]);
    expect(await edges(other)).toEqual([{ id: mirrorId("e_del"), from_row: target, to_row: d.rows[0] }]);
    // Restoring the property counts against the cap again, and is allowed under it.
    expect(statuses(await upload(d.owner, [setProp(prop(there, "relation", { targetDatabaseId: other, backlinkPropertyId: back }))]))).toEqual(["applied"]);
  });
});

describe("edge cases", () => {
  it("stops at each cap, and the next one over is refused", async () => {
    const d = await setup(0);
    await pool.query(
      `INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property)
       SELECT 'p_cap' || lpad(i::text, 20, '0'), $1, $2, 'workspace', 'a', jsonb_build_object('id', 'p_cap' || lpad(i::text, 20, '0'), 'name', 'n' || i, 'version', 0, 'deletedAt', null, 'type', 'text')
       FROM generate_series(1, $3) AS i`,
      [d.database, d.ws, MAX_PROPS - 3],
    );
    await pool.query(
      `INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view)
       SELECT 'v_cap' || i, $1, $2, 'workspace', 'a', '{}' FROM generate_series(1, $3) AS i`,
      [d.database, d.ws, MAX_VIEWS],
    );
    await pool.query(
      `INSERT INTO app.page (id, workspace_id, parent_id, sort_key, kind) SELECT 'r_cap' || i, $2, $1, 'a', 'row' FROM generate_series(1, $3) AS i`,
      [d.database, d.ws, MAX_ROWS - 1],
    );
    const v = { id: "v_over", databaseId: d.database, name: "T", type: "table" };
    const results = await upload(d.owner, [
      newProp(d.database, prop(pid("over"), "text")),
      { op: "PUT", table: "database_view", id: "v_over", data: { database_id: d.database, position: "a", view: JSON.stringify(v) } },
      newPage(id("r"), d.ws, "row", d.database),
      newPage(id("r"), d.ws, "row", d.database),
    ]);
    expect(statuses(results)).toEqual(["rejected:too_large", "rejected:too_large", "applied", "rejected:too_large"]);
  }, 60_000);

  it("skips a later edit to a cell an earlier one failed to write, but not the row's other cells", async () => {
    const d = await setup();
    const r = d.rows[0]!;
    const results = await upload(d.owner, [setCells(r, { [d.num]: "bad" }), setCells(r, { [d.num]: 2 }), setCells(r, { [d.text]: "fine" })]);
    expect(statuses(results)).toEqual(["rejected:invalid", "skipped:dependency", "applied"]);
    expect((await cellsOf(r))!.cells).toEqual({ [d.text]: "fine" });
  });

  it("answers a retry from the ledger, revision included, and a formula chain whose first link failed is kept, not applied", async () => {
    const d = await setup();
    const f = pid("f");
    await upload(d.owner, [newProp(d.database, prop(f, "formula")), { op: "PUT", table: "formula_definition", id: f, data: { database_id: d.database, source: "", rev: 0 } }]);
    const edit: RawOp = { op: "PATCH", table: "formula_definition", id: f, data: { source: "1 +" }, meta: { baseRev: 0 }, opId: "op_bad" };
    const next: RawOp = { op: "PATCH", table: "formula_definition", id: f, data: { source: "2" }, meta: { afterOpId: "op_bad" }, opId: "op_next" };
    expect(statuses(await upload(d.owner, [edit, next]))).toEqual(["rejected:invalid", "skipped:dependency"]);
    const ok: RawOp = { op: "PATCH", table: "formula_definition", id: f, data: { source: "3" }, meta: { baseRev: 0 }, opId: "op_ok" };
    expect((await upload(d.owner, [ok]))[0]).toEqual({ opId: "op_ok", status: "applied", rev: 1 });
    expect((await upload(d.owner, [ok]))[0]).toEqual({ opId: "op_ok", status: "duplicate", originalStatus: "applied", rev: 1 });
    // A chain naming an earlier upload's write reads the ledger.
    const later: RawOp = { op: "PATCH", table: "formula_definition", id: f, data: { source: "4" }, meta: { afterOpId: "op_ok" } };
    expect((await upload(d.owner, [later]))[0]).toMatchObject({ status: "applied", rev: 2 });
  });

  it("treats a value Postgres refuses as the writer's error, and leaves the upload's other writes in place", async () => {
    const d = await setup();
    const r = d.rows[0]!;
    // Well-formed text, but jsonb has no NUL character.
    const results = await upload(d.owner, [setCells(r, { [d.text]: "a\u0000b" }), setCells(r, { [d.num]: 5 })]);
    expect(statuses(results)).toEqual(["rejected:invalid", "applied"]);
    expect((await cellsOf(r))!.cells).toEqual({ [d.num]: 5 });
  });

  it("converts a select's cells when an option goes, and changes nothing when only a name changes", async () => {
    const d = await setup();
    const [a, b] = d.rows;
    await upload(d.owner, [setCells(a!, { [d.sel]: "o_a" }), setCells(b!, { [d.sel]: "o_b" })]);
    await upload(d.owner, [setProp(prop(d.sel, "select", { options: [{ id: "o_a", name: "A" }] }))]);
    expect((await cellsOf(a!))!.cells).toEqual({ [d.sel]: "o_a" });
    expect((await cellsOf(b!))!.unconverted[d.sel]).toMatchObject({ value: "o_b" });
    // Writing the cell settles what was set aside.
    await upload(d.owner, [setCells(b!, { [d.sel]: "o_a" })]);
    expect(await cellsOf(b!)).toEqual({ cells: { [d.sel]: "o_a" }, unconverted: {} });
  });

  it("keeps a database's tables with it in the trash, and refuses writes until it is restored", async () => {
    const d = await setup();
    expect(statuses(await upload(d.owner, [{ op: "PATCH", table: "page", id: d.database, data: { trashed_at: "2026-12-10T00:00:00Z" } }]))).toEqual(["applied"]);
    const results = await upload(d.owner, [setCells(d.rows[0]!, { [d.text]: "x" }), { op: "PATCH", table: "page", id: d.database, data: { trashed_at: null } }, setCells(d.rows[1]!, { [d.text]: "y" })]);
    expect(statuses(results)).toEqual(["rejected:invalid", "applied", "applied"]);
  });
});

import { MAX_RELATIONS_PER_GUEST, type Role } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import { titlePropertyId } from "@workspace/schema/title";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { MAX_PROPS, MAX_ROWS, MAX_VIEWS, mirrorId } from "./databases.ts";
import { BadRequest, parseUpload } from "./parse.ts";
import { deleteForGood, lookAtPage } from "../trash/trash.ts";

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

type Table = "page" | "page_share" | "database_property" | "formula_definition" | "database_view" | "row_values" | "relation_edge" | "property_conflicts";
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
const moveTo = (page: string, scope: "workspace" | "private", parent: string | null = null): RawOp => ({ op: "PATCH", table: "page", id: page, data: { parent_id: parent, scope } });
const scopes = async (database: string) =>
  (await pool.query<{ scope: string }>("SELECT DISTINCT scope FROM app.relation_edge WHERE database_id = $1 UNION SELECT scope FROM app.page WHERE id = $1", [database])).rows.map((r) => r.scope);
/** Two related databases, A and B, each with a row, linked both ways; with C, unrelated. All in the workspace's section. */
async function related(d: Db) {
  const [b, c] = [id("db"), id("db")];
  const [ab, ba] = [pid("ab"), pid("ba")];
  const rowB = id("r");
  const result = await upload(d.owner, [
    newPage(b, d.ws, "database"),
    newPage(c, d.ws, "database"),
    newProp(d.database, prop(ab, "relation", { targetDatabaseId: b, backlinkPropertyId: ba })),
    newProp(b, prop(ba, "relation", { targetDatabaseId: d.database, backlinkPropertyId: ab })),
    newPage(rowB, d.ws, "row", b),
    link(id("e"), ab, d.rows[0]!, rowB),
  ]);
  expect(new Set(statuses(result))).toEqual(new Set(["applied"]));
  expect((await edges(b)).map((e) => e.to_row)).toEqual([d.rows[0]]);
  return { a: d.database, b, c, ab, ba, rowB };
}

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
/** `count` relations of a database to itself, straight into Postgres: a guest who reads the database has them all. */
const selfRelations = (d: { ws: string }, database: string, count: number) =>
  pool.query(
    `INSERT INTO app.database_property (id, database_id, workspace_id, position, property)
     SELECT x.id, $1, $2, 'a', jsonb_build_object('id', x.id, 'name', 'R' || g, 'type', 'relation', 'targetDatabaseId', $1::text)
       FROM generate_series(1, $3::int) g, LATERAL (SELECT rpad('p_' || $1 || '_' || g, 22, '_') AS id) x`,
    [database, d.ws, count],
  );
const shareWith = (guest: string, page: string, level = "view"): RawOp => ({ op: "PUT", table: "page_share", id: `${guest}:${page}`, data: { level } });
const unshare = (guest: string, page: string): RawOp => ({ op: "DELETE", table: "page_share", id: `${guest}:${page}` });
const relationsOf = async (guest: string) => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.guest_relation WHERE user_id = $1", [guest])).rows[0]!.n;
/** A guest, and pages to share with them, each with a database of so many relations; over 100, spread over more databases. */
async function sharing(...relations: number[]) {
  const d = await setup(0);
  const guest = await person(d.ws, "guest");
  const made = relations.map((count) => ({ page: id("p"), count, databases: Array.from({ length: Math.max(1, Math.ceil(count / 100)) }, () => id("db")) }));
  for (const m of made) {
    const ops = [newPage(m.page, d.ws, "page"), ...m.databases.map((x) => newPage(x, d.ws, "database", m.page))];
    expect(new Set(statuses(await upload(d.owner, ops)))).toEqual(new Set(["applied"]));
    for (const [i, x] of m.databases.entries()) await selfRelations(d, x, Math.min(100, m.count - i * 100));
  }
  return { ws: d.ws, owner: d.owner, guest, pages: made.map((m) => m.page), first: made.map((m) => m.databases[0]!) };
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
  it("moves databases into and out of a Private section with the relations between them", async () => {
    const d = await setup();
    const r = await related(d);
    const folder = id("pg");
    // A page holding both related databases moves them together.
    expect(statuses(await upload(d.owner, [newPage(folder, d.ws, "page"), moveTo(r.a, "workspace", folder), moveTo(r.b, "workspace", folder)]))).toEqual(["applied", "applied", "applied"]);
    expect(statuses(await upload(d.owner, [moveTo(folder, "private")]))).toEqual(["applied"]);
    expect([...(await scopes(r.a)), ...(await scopes(r.b))]).toEqual(["private", "private"]);
    expect(statuses(await upload(d.owner, [moveTo(folder, "workspace")]))).toEqual(["applied"]);
    expect([...(await scopes(r.a)), ...(await scopes(r.b))]).toEqual(["workspace", "workspace"]);
    // So does a database with no relation outside it, and one whose relation outside it was deleted with no links left.
    expect(statuses(await upload(d.owner, [moveTo(r.c, "private")]))).toEqual(["applied"]);
    const gone = pid("gone");
    const other = id("db");
    await upload(d.owner, [newPage(other, d.ws, "database"), newProp(other, prop(gone, "relation", { targetDatabaseId: r.b }))]);
    expect(statuses(await upload(d.owner, [setProp({ ...prop(gone, "relation", { targetDatabaseId: r.b }), deletedAt: "2026-12-01T00:00:00.000Z" }), moveTo(other, "private")]))).toEqual(["applied", "applied"]);
  });

});

describe("negative", () => {
  it("refuses a share that would give a guest too many relations, and gives them none of it", async () => {
    const { owner, guest, pages, first } = await sharing(MAX_RELATIONS_PER_GUEST, 1, 0);
    const [full, one, none] = pages as [string, string, string];
    expect(statuses(await upload(owner, [shareWith(guest, full)]))).toEqual(["applied"]);
    const results = await upload(owner, [shareWith(guest, one), shareWith(guest, none)]);
    expect(results).toMatchObject([
      { status: "rejected:too_large", reason: `a guest would see ${MAX_RELATIONS_PER_GUEST + 1} relations between databases, deleted ones included; at most ${MAX_RELATIONS_PER_GUEST}` },
      { status: "applied" },
    ]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST);
    const seen = (await pool.query("SELECT page_id FROM app.guest_page WHERE user_id = $1", [guest])).rows.map((r) => r.page_id);
    expect(seen).toEqual(expect.arrayContaining([full, first[0], none, first[2]]));
    expect(seen).not.toContain(one);
    expect(seen).not.toContain(first[1]);
    expect((await pool.query("SELECT 1 FROM app.page_share WHERE user_id = $1 AND page_id = $2", [guest, one])).rows).toEqual([]);
  });

  it("refuses a relation that would be one too many for a guest, not other properties or relations they don't read", async () => {
    const { owner, guest, pages, first } = await sharing(MAX_RELATIONS_PER_GUEST - 1, 0);
    const [full, hidden] = first as [string, string];
    expect(statuses(await upload(owner, [shareWith(guest, pages[0]!)]))).toEqual(["applied"]);
    const [last, extra, text, out, back] = [pid("last"), pid("extra"), pid("text"), pid("out"), pid("back")];
    expect(statuses(await upload(owner, [newProp(full, prop(last, "relation", { targetDatabaseId: full }))]))).toEqual(["applied"]);
    const results = await upload(owner, [
      newProp(full, prop(extra, "relation", { targetDatabaseId: full })),
      newProp(full, prop(text, "text")),
      newProp(full, prop(out, "relation", { targetDatabaseId: hidden })),
      newProp(hidden, prop(back, "relation", { targetDatabaseId: hidden })),
    ]);
    expect(statuses(results)).toEqual(["rejected:too_large", "applied", "applied", "applied"]);
    expect(results[0]!.reason).toBe(`a guest would see ${MAX_RELATIONS_PER_GUEST + 1} relations between databases, deleted ones included; at most ${MAX_RELATIONS_PER_GUEST}`);
    expect((await pool.query("SELECT 1 FROM app.database_property WHERE id = $1", [extra])).rows).toEqual([]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST);
  });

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
  it("refuses moving a database into or out of a Private section while a relation joins it to one that stays", async () => {
    const d = await setup();
    const r = await related(d);
    const before = await pool.query("SELECT id, scope, parent_id FROM app.page WHERE workspace_id = $1 ORDER BY id", [d.ws]);
    // Its own relation out, and another database's relation in, each hold it.
    const [refused] = await upload(d.owner, [moveTo(r.a, "private")]);
    expect(refused).toMatchObject({ status: "rejected:invalid", reason: expect.stringContaining(`relation with "${r.b}"`) });
    expect(statuses(await upload(d.owner, [moveTo(r.b, "private")]))).toEqual(["rejected:invalid"]);
    const oneWay = id("db");
    await upload(d.owner, [newPage(oneWay, d.ws, "database"), newProp(oneWay, prop(pid("in"), "relation", { targetDatabaseId: r.c }))]);
    expect(statuses(await upload(d.owner, [moveTo(r.c, "private")]))).toEqual(["rejected:invalid"]);
    // Nothing moved, and the links still name only rows the workspace sees.
    expect((await pool.query("SELECT id, scope, parent_id FROM app.page WHERE workspace_id = $1 AND id <> $2 ORDER BY id", [d.ws, oneWay])).rows).toEqual(before.rows);
    expect([...(await scopes(r.a)), ...(await scopes(r.b))]).toEqual(["workspace", "workspace"]);
    // Out of Private alike: two related Private databases, one moving out.
    const [p1, p2, rel] = [id("db"), id("db"), pid("pp")];
    const [row1, row2] = [id("r"), id("r")];
    expect(
      statuses(await upload(d.owner, [newPage(p1, d.ws, "database", null, "private"), newPage(p2, d.ws, "database", null, "private"), newProp(p1, prop(rel, "relation", { targetDatabaseId: p2 })), newPage(row1, d.ws, "row", p1, "private"), newPage(row2, d.ws, "row", p2, "private"), link(id("e"), rel, row1, row2)])),
    ).toEqual(["applied", "applied", "applied", "applied", "applied", "applied"]);
    expect(statuses(await upload(d.owner, [moveTo(p1, "workspace")]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(d.owner, [moveTo(p2, "workspace")]))).toEqual(["rejected:invalid"]);
    expect([...(await scopes(p1)), ...(await scopes(p2))]).toEqual(["private", "private"]);
  });

  it("counts a deleted relation while it has links, and a relation made earlier in the same upload", async () => {
    const d = await setup();
    const r = await related(d);
    const deleted = { ...prop(r.ab, "relation", { targetDatabaseId: r.b, backlinkPropertyId: r.ba }), deletedAt: "2026-12-01T00:00:00.000Z" };
    const deletedBack = { ...prop(r.ba, "relation", { targetDatabaseId: r.a, backlinkPropertyId: r.ab }), deletedAt: "2026-12-01T00:00:00.000Z" };
    expect(statuses(await upload(d.owner, [setProp(deleted), setProp(deletedBack)]))).toEqual(["applied", "applied"]);
    expect(statuses(await upload(d.owner, [moveTo(r.a, "private")]))).toEqual(["rejected:invalid"]);
    // Restored, unlinked and deleted again, it no longer holds the database.
    const [edge] = await edges(r.a);
    expect(
      statuses(await upload(d.owner, [setProp({ ...deleted, deletedAt: null }), setProp({ ...deletedBack, deletedAt: null }), { op: "DELETE", table: "relation_edge", id: edge!.id }, setProp(deleted), setProp(deletedBack), moveTo(r.a, "private")])),
    ).toEqual(["applied", "applied", "applied", "applied", "applied", "applied"]);
    // A relation made in an upload holds a move later in it, which then refuses alone.
    const [x, y, xy] = [id("db"), id("db"), pid("xy")];
    expect(statuses(await upload(d.owner, [newPage(x, d.ws, "database"), newPage(y, d.ws, "database"), newProp(x, prop(xy, "relation", { targetDatabaseId: y })), moveTo(x, "private")]))).toEqual(["applied", "applied", "applied", "rejected:invalid"]);
    expect(await scopes(x)).toEqual(["workspace"]);
  });

  it("counts a deleted relation while a view filters on it, and refuses a link across sections", async () => {
    const d = await setup();
    const r = await related(d);
    const v = { id: id("v"), databaseId: r.a, name: "Linked", type: "table", filters: [{ propertyId: r.ab, operator: "contains", value: [r.rowB] }] };
    const [edge] = await edges(r.a);
    const gone = (x: string, target: string, back: string) => ({ ...prop(x, "relation", { targetDatabaseId: target, backlinkPropertyId: back }), deletedAt: "2026-12-01T00:00:00.000Z" });
    expect(
      statuses(await upload(d.owner, [{ op: "PUT", table: "database_view", id: v.id, data: { database_id: r.a, position: "a", view: JSON.stringify(v) } }, { op: "DELETE", table: "relation_edge", id: edge!.id }, setProp(gone(r.ab, r.b, r.ba)), setProp(gone(r.ba, r.a, r.ab))])),
    ).toEqual(["applied", "applied", "applied", "applied"]);
    // No links are left, but the view still names B's row.
    expect(statuses(await upload(d.owner, [moveTo(r.a, "private")]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(d.owner, [{ op: "DELETE", table: "database_view", id: v.id }, moveTo(r.a, "private")]))).toEqual(["applied", "applied"]);
    // A relation left across sections (as moves could leave one before they checked) takes no new links.
    const [priv, q] = [id("db"), pid("q")];
    const privRow = id("r");
    await upload(d.owner, [newPage(priv, d.ws, "database", null, "private"), newPage(privRow, d.ws, "row", priv, "private")]);
    await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, 'workspace', 'z', $4)", [q, r.c, d.ws, JSON.stringify(prop(q, "relation", { targetDatabaseId: priv }))]);
    const c = id("r");
    await upload(d.owner, [newPage(c, d.ws, "row", r.c)]);
    expect(await upload(d.owner, [link(id("e"), q, c, privRow)])).toMatchObject([{ status: "rejected:invalid", reason: "a relation links rows in the same section" }]);
    expect(await edges(r.c)).toEqual([]);
  });

});

describe("edge cases", () => {
  it("counts what one upload has already shared and unshared toward a guest's relations", async () => {
    const half = MAX_RELATIONS_PER_GUEST / 2;
    const { owner, guest, pages } = await sharing(half, half, 1, 1);
    const [a, b, c, d] = pages as [string, string, string, string];
    // Two halves are exactly the most; one more is refused, until one of them goes, in the same upload.
    expect(statuses(await upload(owner, [shareWith(guest, a), shareWith(guest, b), shareWith(guest, c), unshare(guest, a), shareWith(guest, d)]))).toEqual([
      "applied", "applied", "rejected:too_large", "applied", "applied",
    ]);
    expect(await relationsOf(guest)).toBe(half + 1);
    // As stored now, so a later upload counts the same.
    expect(statuses(await upload(owner, [shareWith(guest, a)]))).toEqual(["rejected:too_large"]);
    expect(statuses(await upload(owner, [unshare(guest, d), shareWith(guest, a)]))).toEqual(["applied", "applied"]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST);
  });

  it("counts what this upload shared before an operation on a database wrote it out", async () => {
    const { owner, guest, pages, first } = await sharing(MAX_RELATIONS_PER_GUEST, 1);
    const results = await upload(owner, [shareWith(guest, pages[0]!), newProp(first[0]!, prop(pid("text"), "text")), shareWith(guest, pages[1]!)]);
    expect(statuses(results)).toEqual(["applied", "applied", "rejected:too_large"]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST);
  });

  it("counts a relation once both its databases are shared, and only against guests who gain by it", async () => {
    const { ws, owner, guest, pages, first } = await sharing(MAX_RELATIONS_PER_GUEST, 0);
    const fresh = await person(ws, "guest");
    const across = newProp(first[0]!, prop(pid("across"), "relation", { targetDatabaseId: first[1]! }));
    expect(statuses(await upload(owner, [across, shareWith(guest, pages[0]!), shareWith(fresh, pages[1]!)]))).toEqual(["applied", "applied", "applied"]);
    // The second has no relation of its own, but brings the one from the first with it.
    expect(statuses(await upload(owner, [shareWith(guest, pages[1]!)]))).toEqual(["rejected:too_large"]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST);
    expect(await relationsOf(fresh)).toBe(0);
  });

  it("counts relations already naming the id of a database being made, as one deleted for good leaves them", async () => {
    const { ws, owner, guest, pages, first } = await sharing(MAX_RELATIONS_PER_GUEST, 0);
    const [again, fresh] = [id("db"), id("db")];
    await pool.query(
      `INSERT INTO app.database_property (id, database_id, workspace_id, position, property) VALUES ($1, $2, $3, 'z', jsonb_build_object('id', $1::text, 'name', 'Left', 'type', 'relation', 'targetDatabaseId', $4::text))`,
      [pid("left"), first[0], ws, again],
    );
    expect(statuses(await upload(owner, [shareWith(guest, pages[0]!), newPage(again, ws, "database", pages[0]!), newPage(fresh, ws, "database", pages[0]!)]))).toEqual(["applied", "rejected:too_large", "applied"]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST);
  });

  it("goes on counting a deleted relation, whose links PowerSync still looks up", async () => {
    const { owner, guest, pages, first } = await sharing(MAX_RELATIONS_PER_GUEST - 1, 0);
    const [last, more] = [prop(pid("last"), "relation", { targetDatabaseId: first[0] }), prop(pid("more"), "relation", { targetDatabaseId: first[0] })];
    expect(statuses(await upload(owner, [shareWith(guest, pages[0]!), newProp(first[0]!, last)]))).toEqual(["applied", "applied"]);
    expect(statuses(await upload(owner, [setProp({ ...last, deletedAt: "2026-12-11T00:00:00Z" }), newProp(first[0]!, more)]))).toEqual(["applied", "rejected:too_large"]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST);
  });

  it("lets a guest already past the most change level, gain a database without relations and lose some, but gain no relation", async () => {
    const { ws, owner, guest, pages, first } = await sharing(MAX_RELATIONS_PER_GUEST, 0, 3);
    const [full, none, few] = pages as [string, string, string];
    expect(statuses(await upload(owner, [shareWith(guest, full)]))).toEqual(["applied"]);
    // Past it, as a guest from before the cap could be.
    await pool.query(
      `INSERT INTO app.database_property (id, database_id, workspace_id, position, property)
       SELECT x.id, $1, $2, 'b', jsonb_build_object('id', x.id, 'name', 'Old ' || g, 'type', 'relation', 'targetDatabaseId', $1::text) FROM generate_series(1, 5) g, LATERAL (SELECT rpad('p_old_' || $1 || '_' || g, 22, '_') AS id) x`,
      [first[0], ws],
    );
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST + 5);
    expect(statuses(await upload(owner, [shareWith(guest, none), shareWith(guest, full, "edit"), shareWith(guest, few)]))).toEqual(["applied", "applied", "rejected:too_large"]);
    expect(await relationsOf(guest)).toBe(MAX_RELATIONS_PER_GUEST + 5);
    expect(statuses(await upload(owner, [unshare(guest, full), shareWith(guest, few)]))).toEqual(["applied", "applied"]);
    expect(await relationsOf(guest)).toBe(3);
  });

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
  it("checks relations only when a move changes section, and lets a database related to itself move", async () => {
    const d = await setup();
    const r = await related(d);
    const folder = id("pg");
    // Under another parent in the same section, a related database moves as before.
    expect(statuses(await upload(d.owner, [newPage(folder, d.ws, "page"), moveTo(r.a, "workspace", folder)]))).toEqual(["applied", "applied"]);
    // A page with no databases under it, and a database whose only relation is to itself.
    const [plain, self, selfRel] = [id("pg"), id("db"), pid("self")];
    const selfRow = id("r");
    expect(
      statuses(await upload(d.owner, [newPage(plain, d.ws, "page"), moveTo(plain, "private"), newPage(self, d.ws, "database"), newProp(self, prop(selfRel, "relation", { targetDatabaseId: self })), newPage(selfRow, d.ws, "row", self), link(id("e"), selfRel, selfRow, selfRow), moveTo(self, "private")])),
    ).toEqual(["applied", "applied", "applied", "applied", "applied", "applied", "applied"]);
    expect(await scopes(self)).toEqual(["private"]);
  });

  it("frees a relation left across sections, and one to a database deleted for good: each can be deleted, and moved past", async () => {
    const d = await setup();
    // As an older move could leave it: a workspace database related to a Private one.
    const [priv, q] = [id("db"), pid("q")];
    await upload(d.owner, [newPage(priv, d.ws, "database", null, "private")]);
    await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, 'workspace', 'z', $4)", [q, d.database, d.ws, JSON.stringify(prop(q, "relation", { targetDatabaseId: priv }))]);
    // Restoring it across sections stays refused; deleting it is allowed.
    const deleted = { ...prop(q, "relation", { targetDatabaseId: priv }), deletedAt: "2026-12-01T00:00:00.000Z" };
    expect(statuses(await upload(d.owner, [setProp(deleted)]))).toEqual(["applied"]);
    expect(statuses(await upload(d.owner, [setProp({ ...deleted, deletedAt: null })]))).toEqual(["rejected:invalid"]);
    // Live again (as it was), a move that brings its two sides together is allowed: the Private one joins the workspace.
    await pool.query("UPDATE app.database_property SET property = $2 WHERE id = $1", [q, JSON.stringify(prop(q, "relation", { targetDatabaseId: priv }))]);
    expect(statuses(await upload(d.owner, [moveTo(priv, "workspace")]))).toEqual(["applied"]);
    // A relation to a database deleted for good holds nothing, and can still be deleted.
    const [gone, toGone] = [id("db"), pid("tg")];
    await upload(d.owner, [newPage(gone, d.ws, "database"), newProp(d.database, prop(toGone, "relation", { targetDatabaseId: gone }))]);
    expect(statuses(await upload(d.owner, [{ op: "PATCH", table: "page", id: gone, data: { trashed_at: "2026-12-10T00:00:00Z" } }]))).toEqual(["applied"]);
    const me = { userId: d.owner, workspaceId: d.ws };
    expect(await deleteForGood(pool, me, gone, (await lookAtPage(pool, me, gone)).mark)).toEqual({ deleted: 1 });
    // With its relation to the rejoined database deleted (no links), only the one to the deleted database is left.
    expect(statuses(await upload(d.owner, [setProp(deleted), moveTo(d.database, "private")]))).toEqual(["applied", "applied"]);
    expect(statuses(await upload(d.owner, [setProp({ ...prop(toGone, "relation", { targetDatabaseId: gone }), deletedAt: "2026-12-01T00:00:00.000Z" })]))).toEqual(["applied"]);
    // Into Private, a move rejoins a relation's sides only in the mover's own Private section, never someone else's.
    const member = await person(d.ws, "member");
    const [w1, w2, mine, theirs] = [id("db"), id("db"), id("db"), id("db")];
    const [toMine, toTheirs] = [pid("tm"), pid("tt")];
    await upload(member, [newPage(w1, d.ws, "database"), newPage(w2, d.ws, "database"), newPage(mine, d.ws, "database", null, "private")]);
    await upload(d.owner, [newPage(theirs, d.ws, "database", null, "private")]);
    const across = (q: string, from: string, to: string) =>
      pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, 'workspace', 'z', $4)", [q, from, d.ws, JSON.stringify(prop(q, "relation", { targetDatabaseId: to }))]);
    await across(toMine, w1, mine);
    await across(toTheirs, w2, theirs);
    expect(statuses(await upload(member, [moveTo(w1, "private")]))).toEqual(["applied"]);
    expect(await upload(member, [moveTo(w2, "private")])).toMatchObject([{ status: "rejected:invalid", reason: expect.stringContaining("a database outside it") }]);
  });

  it("applies only the parts of a view a change names, so two people's changes both stay (decision 0161)", async () => {
    const d = await setup();
    const { v, stored, edit } = await withView(d);
    // Both changed the view as it was: one widened a column offline, one renamed it and added a filter.
    const filters = [{ propertyId: d.text, operator: "isEmpty" }];
    expect(statuses(await upload(d.owner, [edit({ ...v, name: "Open", filters }, ["name", "filters"])]))).toEqual(["applied"]);
    expect(statuses(await upload(await person(d.ws), [edit({ ...v, columnWidths: { [d.text]: 420 } }, [`width:${d.text}`])]))).toEqual(["applied"]);
    expect(await stored()).toEqual({ ...v, name: "Open", filters, columnWidths: { [d.text]: 420 } });
    // Each column is its own part, and one may be put back to the usual width: with the last, there are none.
    expect(statuses(await upload(d.owner, [edit({ ...v, columnWidths: { title: 300 } }, ["width:title"]), edit(v, [`width:${d.text}`])]))).toEqual(["applied", "applied"]);
    expect(await stored()).toEqual({ ...v, name: "Open", filters, columnWidths: { title: 300 } });
    expect(statuses(await upload(d.owner, [edit(v, ["width:title", "filters"])]))).toEqual(["applied"]);
    expect(await stored()).toEqual({ ...v, name: "Open" });
  });

  it("keeps a view's widths when an app that doesn't know them changes it, and a deleted column's", async () => {
    const d = await setup();
    const { v, stored, edit } = await withView(d);
    await upload(d.owner, [edit({ ...v, columnWidths: { [d.text]: 420, title: 300 } }, [`width:${d.text}`, "width:title"])]);
    const whole = (view: object): RawOp => ({ op: "PATCH", table: "database_view", id: v.id, data: { view: JSON.stringify(view) } });
    expect(statuses(await upload(d.owner, [whole({ ...v, name: "Old app" })]))).toEqual(["applied"]);
    expect(await stored()).toEqual({ ...v, name: "Old app", columnWidths: { [d.text]: 420, title: 300 } });
    // A view sent whole with widths has them as sent.
    expect(statuses(await upload(d.owner, [whole({ ...v, columnWidths: { title: 200 } }), whole({ ...v, columnWidths: { [d.text]: 90 } })]))).toEqual(["applied", "applied"]);
    expect((await stored())["columnWidths"]).toEqual({ [d.text]: 90 });
    // Deleted, a property keeps its width for when it is restored, and other changes to the view still go through.
    const gone = { ...prop(d.text, "text"), deletedAt: "2026-12-01T00:00:00.000Z" };
    expect(statuses(await upload(d.owner, [setProp(gone), edit({ ...v, name: "After" }, ["name"])]))).toEqual(["applied", "applied"]);
    expect(await stored()).toEqual({ ...v, name: "After", columnWidths: { [d.text]: 90 } });
  });

  it("keeps each column's total by itself, one it doesn't know too, and through an app that knows of none (decision 0172)", async () => {
    const d = await setup();
    const { v, stored, edit } = await withView(d);
    const filters = [{ propertyId: d.text, operator: "isEmpty" }];
    expect(statuses(await upload(d.owner, [edit({ ...v, filters }, ["filters"])]))).toEqual(["applied"]);
    // Someone who had the view as it was adds totals, and the filter stays.
    expect(statuses(await upload(await person(d.ws), [edit({ ...v, columnTotals: { [d.num]: "sum", [d.text]: "median" } }, [`total:${d.num}`, `total:${d.text}`])]))).toEqual(["applied"]);
    expect(await stored()).toEqual({ ...v, filters, columnTotals: { [d.num]: "sum", [d.text]: "median" } });
    await upload(d.owner, [edit({ ...v, columnWidths: { title: 300 } }, ["width:title"])]);
    const whole: RawOp = { op: "PATCH", table: "database_view", id: v.id, data: { view: JSON.stringify({ ...v, name: "Old app" }) } };
    expect(statuses(await upload(d.owner, [whole]))).toEqual(["applied"]);
    expect(await stored()).toEqual({ ...v, name: "Old app", columnWidths: { title: 300 }, columnTotals: { [d.num]: "sum", [d.text]: "median" } });
    expect(statuses(await upload(d.owner, [edit(v, [`total:${d.num}`, `total:${d.text}`])]))).toEqual(["applied"]);
    expect(await stored()).toEqual({ ...v, name: "Old app", columnWidths: { title: 300 } });
  });

  it("refuses parts and widths a view can't have, changing nothing, and only from those who may edit", async () => {
    const d = await setup();
    const { v, stored, edit } = await withView(d);
    const none = pid("zz");
    const cases: Array<[RawOp, string, RegExp]> = [
      [edit({ ...v, columnWidths: { [none]: 200 } }, [`width:${none}`]), "rejected:invalid", /doesn't have/],
      [edit({ ...v, columnWidths: { [d.text]: 0 } }, [`width:${d.text}`]), "rejected:invalid", /not a view/],
      [edit({ ...v, columnWidths: { [d.text]: 10_001 } }, [`width:${d.text}`]), "rejected:invalid", /not a view/],
      [edit({ ...v, columnWidths: { [d.text]: "wide" } }, [`width:${d.text}`]), "rejected:invalid", /not a view/],
      [edit({ ...v, columnWidths: null }, [`width:${d.text}`]), "rejected:invalid", /widths and totals are by column/],
      [edit({ ...v, columnWidths: 5 }, [`width:${d.text}`]), "rejected:invalid", /widths and totals are by column/],
      [edit({ ...v, columnTotals: { [none]: "sum" } }, [`total:${none}`]), "rejected:invalid", /doesn't have/],
      [edit({ ...v, columnTotals: { [d.num]: "" } }, [`total:${d.num}`]), "rejected:invalid", /not a view/],
      [edit({ ...v, columnTotals: { [d.num]: "s".repeat(31) } }, [`total:${d.num}`]), "rejected:invalid", /not a view/],
      [edit({ ...v, columnTotals: { [d.num]: 5 } }, [`total:${d.num}`]), "rejected:invalid", /not a view/],
      [edit({ ...v, columnTotals: null }, [`total:${d.num}`]), "rejected:invalid", /widths and totals are by column/],
      [edit({ ...v, id: "v_other" }, ["name"]), "rejected:invalid", /id and database/],
      [edit({ ...v, databaseId: "d_other" }, ["name"]), "rejected:invalid", /id and database/],
      [edit({ ...v, name: " " }, ["name"]), "rejected:invalid", /not a view/],
      [edit(v, ["colour"]), "rejected:invalid", /a view has no colour/],
      [edit(v, ["name", "id"]), "rejected:invalid", /a view has no id/],
      [edit([v], ["name"]), "rejected:invalid", /not a view/],
      [edit(null, ["name"]), "rejected:invalid", /not a view/],
      [edit("words", ["name"]), "rejected:invalid", /not a view/],
      [{ op: "PATCH", table: "database_view", id: v.id, data: { position: "z" }, meta: { props: ["name"] } }, "rejected:invalid", /sends the view/],
      [{ op: "PATCH", table: "database_view", id: v.id, data: { view: "{" }, meta: { props: ["name"] } }, "rejected:invalid", /./],
      [edit(v, ["name"], "v_none"), "rejected:not_found", /./],
    ];
    const wrong: string[] = [];
    for (const [i, [o, status, reason]] of cases.entries()) {
      const [result] = await upload(d.owner, [o]);
      if (result!.status !== status || !reason.test(result!.reason ?? "")) wrong.push(`case ${i}: ${result!.status} ${result!.reason ?? ""}`);
    }
    expect(wrong).toEqual([]);
    expect(await stored()).toEqual(v);
    // Someone who can only view, and someone who can see nothing, change nobody's widths.
    const wide = edit({ ...v, columnWidths: { title: 500 } }, ["width:title"]);
    const viewer = await person(d.ws, "guest");
    expect(statuses(await upload(viewer, [wide]))).toEqual(["rejected:not_found"]);
    await upload(d.owner, [{ op: "PUT", table: "page_share" as Table, id: `${viewer}:${d.database}`, data: { user_id: viewer, page_id: d.database, level: "view" } }]);
    expect(statuses(await upload(viewer, [wide, edit({ ...v, columnTotals: { title: "rows" } }, ["total:title"])]))).toEqual(["rejected:forbidden", "rejected:forbidden"]);
    expect(await stored()).toEqual(v);
  });

  it("doesn't hold back a view's other changes for one refused, and does a later one to the same part", async () => {
    const d = await setup();
    const { v, stored, edit } = await withView(d);
    const results = await upload(d.owner, [
      edit({ ...v, columnWidths: { [d.text]: 0 } }, [`width:${d.text}`]),
      edit({ ...v, columnWidths: { [d.num]: 200 } }, [`width:${d.num}`]),
      edit({ ...v, name: "Kept" }, ["name"]),
    ]);
    expect(statuses(results)).toEqual(["rejected:invalid", "applied", "applied"]);
    expect(await stored()).toEqual({ ...v, name: "Kept", columnWidths: { [d.num]: 200 } });
  });

  it("answers a repeated change from its record, and refuses the same change saying it changed something else", async () => {
    const d = await setup();
    const { v, stored, edit } = await withView(d);
    const wide = { ...edit({ ...v, name: "x", columnWidths: { title: 500 } }, ["width:title"]), opId: "op_wide" };
    expect(statuses(await upload(d.owner, [wide]))).toEqual(["applied"]);
    await upload(d.owner, [edit({ ...v, columnWidths: { title: 300 } }, ["width:title"])]);
    expect(statuses(await upload(d.owner, [wide]))).toEqual(["duplicate"]);
    expect(await stored()).toEqual({ ...v, columnWidths: { title: 300 } });
    expect(statuses(await upload(d.owner, [{ ...wide, meta: { props: ["name"] } }]))[0]).not.toBe("applied");
    expect((await stored())["name"]).toBe("All");
  });
});

/** A table view in `d`'s database, what is stored of it, and a change to it naming its parts, as a device sends one. */
async function withView(d: Db) {
  const v = { id: id("v"), databaseId: d.database, name: "All", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] };
  expect(statuses(await upload(d.owner, [{ op: "PUT", table: "database_view", id: v.id, data: { database_id: d.database, position: "a", view: JSON.stringify(v) } }]))).toEqual(["applied"]);
  return {
    v,
    stored: async () => (await pool.query<{ view: Record<string, unknown> }>("SELECT view FROM app.database_view WHERE id = $1", [v.id])).rows[0]!.view,
    edit: (view: unknown, props: string[], viewId = v.id): RawOp => ({ op: "PATCH", table: "database_view", id: viewId, data: { view: JSON.stringify(view) }, meta: { props } }),
  };
}

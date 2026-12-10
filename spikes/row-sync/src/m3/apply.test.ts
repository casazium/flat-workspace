import type { Property } from "@workspace/schema";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "../db.ts";
import { resetPages, addMember } from "../m2/world.ts";
import { applyUpload, checkCell, MAX_AGE_MS, MAX_PROPS, MAX_ROWS, MAX_SKEW_MS, MAX_TEXT, Rejection, type Result } from "./apply.ts";
import { hashOp, type DbOp, type Meta, type OpKind, type Table, type Upload } from "./ops.ts";
import { ensureM3Schema, insertDatabase, insertProperty, insertRows, pid, resetM3, tenProperties } from "./world.ts";

// Against Postgres (`docker compose up -d --wait postgres` in spikes/row-sync). No PowerSync needed.
let db: pg.Client;
let pool: pg.Pool;
const NOW = Date.UTC(2026, 11, 10, 12);
let n = 0;

const P = Object.fromEntries(tenProperties().map((p) => [p.name, p])) as Record<string, Property>;
const [TITLE, NOTES, ESTIMATE, STATUS, TAGS, DUE, DONE, OWNER, LINK, SCORE] = tenProperties().map((p) => p.id) as [string, string, string, string, string, string, string, string, string, string];

function op(table: Table, kind: OpKind, id: string, data: Record<string, unknown> = {}, meta: Partial<Meta> = {}): DbOp {
  const base = { op: kind, table, id, data, ...meta };
  const full = { opId: `op-${++n}`, createdAt: NOW, ...base };
  return { ...full, hash: hashOp(full) };
}
const cells = (id: string, data: Record<string, unknown>, props: string[] = Object.keys(data)) => op("row_values", "PATCH", id, { cells: JSON.stringify(data) }, { props });
const formula = (id: string, source: string, meta: Partial<Meta>) => op("formula_definition", "PATCH", id, { source }, meta);
const upload = (ops: DbOp[], installId = "install-1"): Upload => ({ installId, ops });
const apply = (user: string, ops: DbOp[], { installId = "install-1", now = NOW } = {}) => applyUpload(pool, user, upload(ops, installId), { now });
const statuses = async (user: string, ...ops: DbOp[]) => (await apply(user, ops)).map((r) => r.status);
const rowCells = async (id: string) => (await db.query<{ cells: Record<string, unknown> }>("SELECT cells FROM row_values WHERE id = $1", [id])).rows[0]?.cells;
const def = async (id: string) => (await db.query<{ source: string; rev: number; updated_by: string | null }>("SELECT source, rev, updated_by FROM formula_definition WHERE id = $1", [id])).rows[0];
const conflicts = async () => (await db.query("SELECT property_id, author_id, source, base_rev FROM property_conflicts ORDER BY created_at, id")).rows;
const ref = (id: string) => `[#${id}]`;

beforeAll(async () => {
  db = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 6 });
  await ensureM3Schema(db);
  await seed(db, { rowsA: 0, rowsB: 0 });
});
afterAll(async () => {
  await resetM3(db);
  await pool.end();
  await db.end();
});
beforeEach(async () => {
  await resetPages(db);
  await resetM3(db);
  await addMember(db, "ws-a", "gina", "guest");
  // dbA in ws-a with the ten properties and one row; dbB in ws-b; dbP is bob's Private database in ws-a.
  await insertDatabase(db, "dbA", "ws-a");
  await insertDatabase(db, "dbB", "ws-b");
  await insertDatabase(db, "dbP", "ws-a", { scope: "private", ownerId: "bob" });
  for (const [i, p] of tenProperties().entries()) await insertProperty(db, "ws-a", "dbA", p, String(i));
  await insertProperty(db, "ws-b", "dbB", { ...P["Title"]!, id: pid("btitle") });
  await insertProperty(db, "ws-a", "dbP", { ...P["Title"]!, id: pid("ptitle") });
  await db.query(`INSERT INTO row_values (id, workspace_id, database_id, cells) VALUES ('r1', 'ws-a', 'dbA', $1), ('b1', 'ws-b', 'dbB', '{}'), ('p1', 'ws-a', 'dbP', '{}')`, [
    JSON.stringify({ [TITLE]: "First", [ESTIMATE]: 3 }),
  ]);
});

describe("positive", () => {
  it("creates a row and applies only the cells each edit lists, so edits to different cells of one row both survive", async () => {
    expect(await statuses("bob", op("row_values", "PUT", "r2", { workspace_id: "ws-a", database_id: "dbA", cells: JSON.stringify({ [TITLE]: "New", [STATUS]: "todo" }) }))).toEqual(["applied"]);
    // Two devices that both had { Title: "New", Status: "todo" } each send their whole object, changing one cell.
    const fromAlice = cells("r2", { [TITLE]: "Renamed by alice", [STATUS]: "todo" }, [TITLE]);
    const fromBob = cells("r2", { [TITLE]: "New", [STATUS]: "done" }, [STATUS]);
    expect(await statuses("alice", fromAlice)).toEqual(["applied"]);
    expect(await statuses("bob", fromBob)).toEqual(["applied"]);
    expect(await rowCells("r2")).toEqual({ [TITLE]: "Renamed by alice", [STATUS]: "done" });
  });

  it("lets the later edit of the same cell win", async () => {
    await statuses("alice", cells("r1", { [TITLE]: "alice's" }));
    await statuses("bob", cells("r1", { [TITLE]: "bob's" }));
    expect((await rowCells("r1"))![TITLE]).toBe("bob's");
  });

  it("accepts a valid value of every writable type", async () => {
    const values = { [TITLE]: "T", [NOTES]: "", [ESTIMATE]: -2.5, [STATUS]: "doing", [TAGS]: ["todo", "done"], [DUE]: "2027-01-31", [DONE]: false, [OWNER]: "alice", [LINK]: "https://example.com/x?y=1" };
    expect(await statuses("bob", cells("r1", values))).toEqual(["applied"]);
    expect(await rowCells("r1")).toEqual(values);
  });

  it("creates a formula property and its definition at rev 0, then edits at the base revision", async () => {
    const id = pid("total");
    const prop: Property = { id, name: "Total", type: "formula", version: 0, deletedAt: null };
    const results = await apply("bob", [
      op("database_property", "PUT", id, { workspace_id: "ws-a", database_id: "dbA", position: "z", property: JSON.stringify(prop) }),
      op("formula_definition", "PUT", id, { workspace_id: "ws-a", database_id: "dbA", language_version: 1, source: "", rev: 0 }),
    ]);
    expect(results.map((r) => [r.status, r.rev])).toEqual([["applied", undefined], ["applied", 0]]);
    const edit = await apply("bob", [formula(id, `${ref(ESTIMATE)} * 2`, { baseRev: 0 })]);
    expect(edit).toEqual([expect.objectContaining({ status: "applied", rev: 1 })]);
    expect(await def(id)).toEqual({ source: `${ref(ESTIMATE)} * 2`, rev: 1, updated_by: "bob" });
  });

  it("applies a device's chain of edits, in one request or across two", async () => {
    const first = formula(SCORE, "1", { baseRev: 0 });
    const second = formula(SCORE, "2", { baseRev: 0, afterOpId: first.opId });
    expect((await apply("bob", [first, second])).map((r) => [r.status, r.rev])).toEqual([["applied", 1], ["applied", 2]]);
    const third = formula(SCORE, "3", { baseRev: 2 });
    const fourth = formula(SCORE, "4", { baseRev: 2, afterOpId: third.opId });
    await apply("bob", [third]);
    expect((await apply("bob", [fourth]))[0]).toMatchObject({ status: "applied", rev: 4 });
    expect(await def(SCORE)).toMatchObject({ source: "4", rev: 4 });
  });

  it("answers a retried request (its response lost) with duplicates carrying the original status and rev", async () => {
    const ops = [formula(SCORE, ref(ESTIMATE), { baseRev: 0 }), cells("r1", { [DONE]: true })];
    const first = await apply("bob", ops);
    const again = await apply("bob", ops);
    expect(first.map((r) => r.status)).toEqual(["applied", "applied"]);
    expect(again).toEqual([
      { opId: ops[0]!.opId, status: "duplicate", originalStatus: "applied", rev: 1 },
      { opId: ops[1]!.opId, status: "duplicate", originalStatus: "applied" },
    ]);
    expect(await def(SCORE)).toMatchObject({ rev: 1 });
  });

  it("applies the same request sent twice at once exactly once", async () => {
    const ops = [formula(SCORE, "7", { baseRev: 0 })];
    const both = await Promise.all([apply("bob", ops), apply("bob", ops)]);
    expect(both.map((r) => r[0]!.status).sort()).toEqual(["applied", "duplicate"]);
    expect(await def(SCORE)).toMatchObject({ source: "7", rev: 1 });
    const { rows } = await db.query("SELECT count(*)::int AS n FROM write_ledger WHERE op_id = $1", [ops[0]!.opId]);
    expect(rows[0].n).toBe(1);
  });

  it("completes a batch with one rejected operation: the others apply", async () => {
    const results = await apply("bob", [cells("r1", { [TITLE]: "ok" }), cells("r1", { [STATUS]: "nope" }), formula(SCORE, "1 + 1", { baseRev: 0 })]);
    expect(results.map((r) => r.status)).toEqual(["applied", "rejected:invalid", "applied"]);
    expect((await rowCells("r1"))![TITLE]).toBe("ok");
    expect(await def(SCORE)).toMatchObject({ rev: 1 });
  });

  it("renames and moves a property, and deletes a row", async () => {
    const renamed = { ...P["Notes"]!, name: "Comments" };
    expect(await statuses("bob", op("database_property", "PATCH", NOTES, { property: JSON.stringify(renamed), position: "0a" }), op("row_values", "DELETE", "r1"))).toEqual([
      "applied",
      "applied",
    ]);
    const { rows } = await db.query("SELECT position, property FROM database_property WHERE id = $1", [NOTES]);
    expect(rows[0].position).toBe("0a");
    expect(JSON.parse(rows[0].property).name).toBe("Comments");
    expect(await rowCells("r1")).toBeUndefined();
  });

  it("lets the owner of a Private database write to it", async () => {
    expect(await statuses("bob", cells("p1", { [pid("ptitle")]: "mine" }))).toEqual(["applied"]);
  });
});

describe("negative", () => {
  it("keeps the losing source of two offline edits at the same base, for its author only", async () => {
    expect((await apply("alice", [formula(SCORE, "1", { baseRev: 0 })]))[0]).toMatchObject({ status: "applied", rev: 1 });
    expect((await apply("bob", [formula(SCORE, "2", { baseRev: 0 })]))[0]).toMatchObject({ status: "conflict", rev: 1 });
    expect(await def(SCORE)).toMatchObject({ source: "1", rev: 1, updated_by: "alice" });
    expect(await conflicts()).toEqual([{ property_id: SCORE, author_id: "bob", source: "2", base_rev: 0 }]);
  });

  it("skips the rest of a chain whose first edit lost, keeping each source for its author", async () => {
    const first = formula(SCORE, "10", { baseRev: 0 });
    const second = formula(SCORE, "20", { baseRev: 0, afterOpId: first.opId });
    await apply("alice", [formula(SCORE, `"alice"`, { baseRev: 0 })]);
    const results = await apply("bob", [first, second]);
    expect(results.map((r) => r.status)).toEqual(["conflict", "skipped:dependency"]);
    expect((await conflicts()).map((c) => c.source)).toEqual(["10", "20"]);
    expect(await def(SCORE)).toMatchObject({ source: `"alice"`, rev: 1 });
  });

  it("skips an edit naming an earlier write the server never saw, or one from another install", async () => {
    expect(await statuses("bob", formula(SCORE, "1", { baseRev: 0, afterOpId: "never-sent" }))).toEqual(["skipped:dependency"]);
    const first = formula(SCORE, "2", { baseRev: 0 });
    expect(await apply("bob", [first], { installId: "install-other" })).toEqual([expect.objectContaining({ status: "applied", rev: 1 })]);
    // The chain is per install: bob's other device didn't write `first`, so naming it continues nothing.
    expect(await statuses("bob", formula(SCORE, "3", { baseRev: 1, afterOpId: first.opId }))).toEqual(["skipped:dependency"]);
    expect(await statuses("bob", formula(SCORE, "4", { baseRev: 1 }))).toEqual(["applied"]);
  });

  it("refuses a definition edit with no base, or with a source that isn't a valid stored formula", async () => {
    expect(await statuses("bob", formula(SCORE, "1", {}))).toEqual(["rejected:invalid"]);
    // One request each: after a refusal, the rest of a request's writes to the same formula would be skipped.
    for (const source of ["[Estimate] * 2", "1 +", ref(pid("missing")), "IF(1, 2, 3)"]) {
      expect(await statuses("bob", formula(SCORE, source, { baseRev: 0 })), source).toEqual(["rejected:invalid"]);
    }
    expect(await statuses("bob", op("formula_definition", "PATCH", SCORE, { source: "1", language_version: 99 }, { baseRev: 0 }))).toEqual(["rejected:invalid"]);
    expect(await def(SCORE)).toMatchObject({ source: "", rev: 0 });
  });

  it("refuses a cell edit that doesn't list its properties", async () => {
    expect(await statuses("bob", op("row_values", "PATCH", "r1", { cells: JSON.stringify({ [TITLE]: "x" }) }))).toEqual(["rejected:invalid"]);
  });

  it.each([
    ["text", TITLE, 5],
    ["text", TITLE, "x".repeat(MAX_TEXT + 1)],
    ["number", ESTIMATE, "3"],
    ["number", ESTIMATE, true],
    ["select", STATUS, "maybe"],
    ["multi-select", TAGS, ["todo", "todo"]],
    ["multi-select", TAGS, "todo"],
    ["date", DUE, "next week"],
    ["date", DUE, "2027-13-01"],
    ["checkbox", DONE, "yes"],
    ["person", OWNER, "carol"],
    ["URL", LINK, "javascript:alert(1)"],
    ["URL", LINK, "not a url"],
    ["formula", SCORE, 1],
    ["unknown", pid("nothing"), "x"],
  ])("refuses a bad %s value", async (_, prop, value) => {
    expect(await statuses("bob", cells("r1", { [prop]: value }))).toEqual(["rejected:invalid"]);
    expect(await rowCells("r1")).toEqual({ [TITLE]: "First", [ESTIMATE]: 3 });
  });

  it("refuses cells of a deleted property, numbers JSON can't carry, relation and rollup cells, and non-JSON cells", () => {
    const none = new Set<string>();
    // JSON turns Infinity and NaN into null, which clears a cell; the check still refuses them if they arrive.
    for (const bad of [Number.POSITIVE_INFINITY, Number.NaN]) expect(() => checkCell(P["Estimate"], bad, none)).toThrow(Rejection);
    expect(() => checkCell({ ...P["Title"]!, deletedAt: "2026-12-10T00:00:00.000Z" }, "x", none)).toThrow(Rejection);
    expect(() => checkCell({ id: pid("rel"), name: "Rel", type: "relation", targetDatabaseId: "dbB", version: 0, deletedAt: null }, [], none)).toThrow(/aren't written/);
    expect(() =>
      checkCell({ id: pid("roll"), name: "Roll", type: "rollup", relationPropertyId: pid("rel"), targetPropertyId: TITLE, aggregate: "count", version: 0, deletedAt: null }, 1, none),
    ).toThrow(/aren't written/);
    return expect(statuses("bob", op("row_values", "PATCH", "r1", { cells: "{not json" }, { props: [TITLE] }))).resolves.toEqual(["rejected:invalid"]);
  });

  it("answers not_found to a non-member, a guest, another workspace's id, someone else's Private database and a taken id", async () => {
    expect(await statuses("carol", cells("r1", { [TITLE]: "x" }), formula(SCORE, "1", { baseRev: 0 }))).toEqual(["rejected:not_found", "rejected:not_found"]);
    expect(await statuses("gina", cells("r1", { [TITLE]: "x" }))).toEqual(["rejected:not_found"]);
    expect(await statuses("alice", cells("p1", { [pid("ptitle")]: "x" }))).toEqual(["rejected:not_found"]);
    expect(await statuses("bob", op("row_values", "PUT", "r9", { workspace_id: "ws-a", database_id: "dbB", cells: "{}" }))).toEqual(["rejected:not_found"]);
    expect(await statuses("bob", op("row_values", "PUT", "r1", { workspace_id: "ws-a", database_id: "dbA", cells: "{}" }))).toEqual(["rejected:not_found"]);
    expect(await statuses("bob", op("row_values", "PUT", "dbB", { workspace_id: "ws-a", database_id: "dbA", cells: "{}" }))).toEqual(["rejected:not_found"]);
    expect(await statuses("bob", cells("nope", { [TITLE]: "x" }), op("row_values", "DELETE", "b1"))).toEqual(["rejected:not_found", "rejected:not_found"]);
  });

  it("refuses the same opId with a different payload", async () => {
    const first = cells("r1", { [TITLE]: "a" });
    await apply("bob", [first]);
    const changed = { ...first, data: { cells: JSON.stringify({ [TITLE]: "b" }) } };
    expect(await apply("bob", [{ ...changed, hash: hashOp(changed) }])).toEqual([{ opId: first.opId, status: "rejected:payload_mismatch" }]);
  });

  it.each([
    ["a type change", op("database_property", "PATCH", TITLE, { property: JSON.stringify({ ...P["Estimate"]!, id: TITLE }) })],
    ["a property under another id", op("database_property", "PATCH", TITLE, { property: JSON.stringify({ ...P["Title"]!, id: NOTES }) })],
    ["a non-text position", op("database_property", "PATCH", TITLE, { position: 7 })],
    ["deleting a property", op("database_property", "DELETE", TITLE)],
    ["deleting a definition", op("formula_definition", "DELETE", SCORE)],
    ["a cell edit with another column", op("row_values", "PATCH", "r1", { cells: "{}", database_id: "dbB" }, { props: [TITLE] })],
    ["a property that isn't one", op("database_property", "PUT", pid("bad"), { workspace_id: "ws-a", database_id: "dbA", position: "z", property: "{}" })],
    ["a new property with a non-text position", op("database_property", "PUT", pid("bad2"), { workspace_id: "ws-a", database_id: "dbA", position: 3, property: JSON.stringify({ ...P["Title"]!, id: pid("bad2") }) })],
    ["a definition edit setting rev", op("formula_definition", "PATCH", SCORE, { rev: 9 }, { baseRev: 0 })],
    ["a new definition claiming a revision", op("formula_definition", "PUT", pid("claims"), { workspace_id: "ws-a", database_id: "dbA", rev: 3 })],
  ])("refuses %s as invalid", async (_, write) => {
    expect(await statuses("bob", write)).toEqual(["rejected:invalid"]);
  });

  it("refuses a definition for a property that isn't a formula", async () => {
    expect(await statuses("bob", op("formula_definition", "PUT", pid("plain"), { workspace_id: "ws-a", database_id: "dbA" }))).toEqual(["rejected:not_found"]);
  });

  it("refuses writes from a clock running ahead and expires those over 30 days old", async () => {
    const ahead = { ...cells("r1", { [TITLE]: "x" }), createdAt: NOW + MAX_SKEW_MS + 1 };
    const old = { ...cells("r1", { [TITLE]: "y" }), createdAt: NOW - MAX_AGE_MS - 1 };
    expect(await statuses("bob", ahead, old)).toEqual(["rejected:clock", "expired"]);
  });
});

describe("edge cases", () => {
  it("clears a listed cell that the object no longer has, or that is null", async () => {
    expect(await statuses("bob", cells("r1", { [TITLE]: "kept" }, [ESTIMATE, TITLE]))).toEqual(["applied"]);
    expect(await rowCells("r1")).toEqual({ [TITLE]: "kept" });
    await statuses("bob", cells("r1", { [TITLE]: null }));
    expect(await rowCells("r1")).toEqual({});
  });

  it("accepts the longest text, Unicode, and an empty formula", async () => {
    const long = `é😀${"x".repeat(MAX_TEXT - 3)}`;
    expect(await statuses("bob", cells("r1", { [TITLE]: long }), formula(SCORE, "", { baseRev: 0 }))).toEqual(["applied", "applied"]);
    expect((await rowCells("r1"))![TITLE]).toBe(long);
  });

  it("skips later writes to a row whose creation failed in the same request, but not other cells after a bad one", async () => {
    const bad = op("row_values", "PUT", "r3", { workspace_id: "ws-a", database_id: "dbA", cells: JSON.stringify({ [STATUS]: "nope" }) });
    expect(await statuses("bob", bad, cells("r3", { [TITLE]: "x" }), cells("r1", { [STATUS]: "nope" }), cells("r1", { [TITLE]: "fine" }), cells("r1", { [STATUS]: "todo" }))).toEqual([
      "rejected:invalid",
      "skipped:dependency",
      "rejected:invalid",
      "applied",
      "skipped:dependency",
    ]);
  });

  it("skips a definition whose property failed to create in the same request", async () => {
    const id = pid("late");
    expect(
      await statuses(
        "bob",
        op("database_property", "PUT", id, { workspace_id: "ws-a", database_id: "dbA", position: "z", property: JSON.stringify({ id, name: "", type: "formula", version: 0, deletedAt: null }) }),
        op("formula_definition", "PUT", id, { workspace_id: "ws-a", database_id: "dbA", source: "" }),
      ),
    ).toEqual(["rejected:invalid", "skipped:dependency"]);
  });

  it("keeps one conflict for a lost write retried, and returns its rev again", async () => {
    await apply("alice", [formula(SCORE, "1", { baseRev: 0 })]);
    const losing = formula(SCORE, "2", { baseRev: 0 });
    expect(await apply("bob", [losing])).toEqual([{ opId: losing.opId, status: "conflict", rev: 1 }]);
    expect(await apply("bob", [losing])).toEqual([{ opId: losing.opId, status: "duplicate", originalStatus: "conflict", rev: 1 }]);
    expect(await conflicts()).toHaveLength(1);
  });

  it("accepts an edit at the current rev even when its chain broke, since the device has caught up", async () => {
    await apply("alice", [formula(SCORE, "1", { baseRev: 0 })]);
    expect(await statuses("bob", formula(SCORE, "2", { baseRev: 1 }))).toEqual(["applied"]);
  });

  it(`refuses property ${MAX_PROPS + 1} of a database with rejected:limit`, async () => {
    // dbP has one property already: these make 199.
    for (let i = 0; i < MAX_PROPS - 2; i++) await insertProperty(db, "ws-a", "dbP", { ...P["Title"]!, id: pid(`x${i}`) });
    const prop = (id: string) => op("database_property", "PUT", id, { workspace_id: "ws-a", database_id: "dbP", position: "z", property: JSON.stringify({ ...P["Title"]!, id }) });
    expect(await statuses("bob", prop(pid("last")), prop(pid("over")))).toEqual(["applied", "rejected:limit"]);
  });

  it(`refuses row ${MAX_ROWS + 1} of a database with rejected:limit`, async () => {
    await insertRows(db, "ws-a", "dbP", MAX_ROWS - 2, { prefix: "many" });
    const row = (id: string) => op("row_values", "PUT", id, { workspace_id: "ws-a", database_id: "dbP", cells: "{}" });
    expect(await statuses("bob", row("last"), row("over"))).toEqual(["applied", "rejected:limit"]);
  }, 60_000);

  it("rolls back a request, ledger included, when the server fails midway", async () => {
    const ok = cells("r1", { [TITLE]: "rolled back" });
    const broken = { ...op("row_values", "PATCH", "r1", { cells: "{}" }, { props: [TITLE] }), table: "page" as Table };
    await expect(apply("bob", [ok, broken])).rejects.toThrow();
    expect((await rowCells("r1"))![TITLE]).toBe("First");
    expect(await statuses("bob", ok)).toEqual(["applied"]);
  });

  it("returns one result per operation, in order, even when every one fails", async () => {
    const ops = [cells("nope", { [TITLE]: "x" }), formula(SCORE, "1 +", { baseRev: 0 })];
    const results: Result[] = await apply("bob", ops);
    expect(results.map((r) => r.opId)).toEqual(ops.map((o) => o.opId));
  });
});

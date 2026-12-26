import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { refreshGraphStatus, refreshMissingGraphStatus } from "./graph-status.ts";
import { applyUpload, type Result } from "./upload/apply.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * The server's graph status of formulas and rollups (M3 PR 6c, decision 0053): computed from the workspace section's
 * whole schema in the transaction of each upload that changes a property, a definition or a database page, and once at
 * start for workspaces made before the table. Each test makes its own workspace through uploads.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const pid = (name: string) => `p_${`${name}_${++n}`.padEnd(22, "_")}`;
const NOW = Date.UTC(2026, 11, 10, 12);

type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown>; meta?: Record<string, unknown> };
let ops = 0;
async function upload(actor: string, list: RawOp[]): Promise<Result[]> {
  const raw = list.map((o) => ({ op: o.op, table: o.table, id: o.id, ...(o.data === undefined ? {} : { data: o.data }), metadata: JSON.stringify({ opId: `op_${++ops}`, createdAt: NOW - 1000, ...o.meta }) }));
  return (await applyUpload(pool, actor, parseUpload({ installId: "i1", ops: raw }), { now: NOW, forGood: true })).results;
}
const prop = (p: string, type: string, extra: Record<string, unknown> = {}) => ({ id: p, name: `N ${p.slice(2, 12)}`, version: 0, deletedAt: null as string | null, type, ...extra });
const newPage = (page: string, ws: string, scope = "workspace"): RawOp => ({ op: "PUT", table: "page", id: page, data: { workspace_id: ws, parent_id: null, sort_key: "a", title: page, kind: "database", scope } });
const newProp = (database: string, property: ReturnType<typeof prop>): RawOp => ({ op: "PUT", table: "database_property", id: property.id, data: { database_id: database, position: "a", property: JSON.stringify(property) } });
const setProp = (property: ReturnType<typeof prop>): RawOp => ({ op: "PATCH", table: "database_property", id: property.id, data: { property: JSON.stringify(property) } });
const newFormula = (database: string, p: string, source: string): RawOp => ({ op: "PUT", table: "formula_definition", id: p, data: { database_id: database, language_version: 1, source, rev: 0 } });

type Status = { id: string; database_id: string; state: string; effective_version: number; date_target: boolean };
const statusOf = async (ws: string): Promise<Record<string, Omit<Status, "id">>> =>
  Object.fromEntries(
    (await pool.query<Status>("SELECT id, database_id, state, effective_version, date_target FROM app.formula_graph_status WHERE workspace_id = $1 ORDER BY id", [ws])).rows.map(({ id: key, ...rest }) => [key, rest]),
  );
const versions = async (ws: string) => (await pool.query<{ id: string; xmin: string }>("SELECT id, xmin::text FROM app.formula_graph_status WHERE workspace_id = $1 ORDER BY id", [ws])).rows;

/**
 * Two databases: A links to B; A sums B's numbers, takes B's latest date, and has a formula of its own. B has a number
 * and a date.
 */
async function workspace() {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  const owner = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [owner]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [ws, owner]);
  const [a, b] = [id("dbA"), id("dbB")];
  const p = { rel: pid("rel"), sum: pid("sum"), latest: pid("latest"), f: pid("f"), num: pid("num"), when: pid("when") };
  const made = await upload(owner, [
    newPage(a, ws),
    newPage(b, ws),
    newProp(b, prop(p.num, "number", { format: "plain" })),
    newProp(b, prop(p.when, "date")),
    newProp(a, prop(p.rel, "relation", { targetDatabaseId: b })),
    newProp(a, prop(p.sum, "rollup", { relationPropertyId: p.rel, targetPropertyId: p.num, aggregate: "sum" })),
    newProp(a, prop(p.latest, "rollup", { relationPropertyId: p.rel, targetPropertyId: p.when, aggregate: "max" })),
    newProp(a, prop(p.f, "formula")),
    newFormula(a, p.f, "1"),
  ]);
  expect(new Set(made.map((r) => r.status))).toEqual(new Set(["applied"]));
  return { ws, owner, a, b, p };
}
const ok = (database: string, dateTarget = false) => ({ database_id: database, state: "ok", effective_version: 1, date_target: dateTarget });

describe("positive", () => {
  it("stores each formula and rollup's status when an upload makes them", async () => {
    const { ws, a, p } = await workspace();
    expect(await statusOf(ws)).toEqual({ [p.sum]: ok(a), [p.latest]: ok(a, true), [p.f]: ok(a) });
  });

  it("follows a cycle made across both databases, and its end", async () => {
    const { ws, owner, a, b, p } = await workspace();
    const [back, loop] = [pid("back"), pid("loop")];
    // B sums A's sum back: A's sum, then, sums B's loop, which sums A's sum.
    await upload(owner, [
      newProp(b, prop(back, "relation", { targetDatabaseId: a })),
      newProp(b, prop(loop, "rollup", { relationPropertyId: back, targetPropertyId: p.sum, aggregate: "sum" })),
      setProp(prop(p.sum, "rollup", { relationPropertyId: p.rel, targetPropertyId: loop, aggregate: "sum" })),
    ]);
    const cyclic = await statusOf(ws);
    expect([cyclic[p.sum]?.state, cyclic[loop]?.state]).toEqual(["cycle", "cycle"]);
    expect(cyclic[loop]?.database_id).toBe(b);
    await upload(owner, [setProp(prop(p.sum, "rollup", { relationPropertyId: p.rel, targetPropertyId: p.num, aggregate: "sum" }))]);
    const ended = await statusOf(ws);
    expect([ended[p.sum]?.state, ended[loop]?.state]).toEqual(["ok", "ok"]);
  });

  it("computes the status at start for workspaces that have formulas but none stored, once", async () => {
    const { ws, a, p } = await workspace();
    const before = await statusOf(ws);
    await pool.query("DELETE FROM app.formula_graph_status WHERE workspace_id = $1", [ws]);
    expect(await refreshMissingGraphStatus(pool)).toBeGreaterThanOrEqual(1);
    expect(await statusOf(ws)).toEqual(before);
    expect(await statusOf(ws)).toEqual({ [p.sum]: ok(a), [p.latest]: ok(a, true), [p.f]: ok(a) });
    expect(await refreshMissingGraphStatus(pool)).toBe(0);
  });
});

describe("negative", () => {
  it("says deleted for a rollup whose target property was deleted, and leaves a refused upload's status alone", async () => {
    const { ws, owner, a, p } = await workspace();
    await upload(owner, [setProp({ ...prop(p.num, "number", { format: "plain" }), deletedAt: "2026-12-10T00:00:00.000Z" })]);
    expect((await statusOf(ws))[p.sum]).toEqual({ ...ok(a), state: "deleted" });
    const before = await versions(ws);
    // A stranger's change is refused: nothing is computed again.
    const stranger = id("u");
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [stranger]);
    const refused = await upload(stranger, [setProp(prop(p.num, "number", { format: "plain" }))]);
    expect(refused[0]!.status).toMatch(/^rejected/);
    expect(await versions(ws)).toEqual(before);
    // Nor is anything computed: with the stored status gone, a refused change doesn't bring it back.
    await pool.query("DELETE FROM app.formula_graph_status WHERE workspace_id = $1", [ws]);
    const wrong = await upload(owner, [newProp(a, prop(pid("bad"), "relation", { targetDatabaseId: "db_none" }))]);
    expect(wrong[0]!.status).toBe("rejected:not_found");
    expect(await statusOf(ws)).toEqual({});
  });

  it("keeps no status for a Private database's formulas, nor for one moved into Private", async () => {
    const { ws, owner, a, b, p } = await workspace();
    const mine = id("dbP");
    const f = pid("pf");
    await upload(owner, [newPage(mine, ws, "private"), newProp(mine, prop(f, "formula")), newFormula(mine, f, "2")]);
    expect(Object.keys(await statusOf(ws))).not.toContain(f);
    // A relates to B, so A moves into Private only with B: alone it's refused, and keeps its status.
    expect((await upload(owner, [{ op: "PATCH", table: "page", id: a, data: { scope: "private" } }]))[0]!.status).toBe("rejected:invalid");
    expect(p.sum in (await statusOf(ws))).toBe(true);
    const folder = id("pg");
    const moved = await upload(owner, [
      { op: "PUT", table: "page", id: folder, data: { workspace_id: ws, parent_id: null, sort_key: "a", title: folder, scope: "workspace" } },
      { op: "PATCH", table: "page", id: a, data: { parent_id: folder } },
      { op: "PATCH", table: "page", id: b, data: { parent_id: folder } },
      { op: "PATCH", table: "page", id: folder, data: { scope: "private" } },
    ]);
    expect(moved.map((r) => r.status)).toEqual(["applied", "applied", "applied", "applied"]);
    expect(await statusOf(ws)).toEqual({});
    expect(p.f in (await statusOf(ws))).toBe(false);
  });
});

describe("edge cases", () => {
  it("rewrites nothing when a status doesn't change, and computes nothing for a cell edit", async () => {
    const { ws, owner, a, p } = await workspace();
    const before = await versions(ws);
    // A new text property changes the schema, not any status.
    await upload(owner, [newProp(a, prop(pid("note"), "text"))]);
    expect(await versions(ws)).toEqual(before);
    await refreshGraphStatus(pool as never as Parameters<typeof refreshGraphStatus>[0], [ws, ws]);
    expect(await versions(ws)).toEqual(before);
    expect(Object.keys(await statusOf(ws)).sort()).toEqual([p.sum, p.latest, p.f].sort());
  });

  it("follows a database page: kept through the trash, deleted with the database", async () => {
    const { ws, owner, a, b, p } = await workspace();
    await upload(owner, [{ op: "PATCH", table: "page", id: b, data: { trashed_at: "2026-12-10T00:00:00Z" } }]);
    expect((await statusOf(ws))[p.sum]?.state).toBe("ok");
    const removed = await upload(owner, [{ op: "DELETE", table: "page", id: b }]);
    expect(removed[0]!.status).toBe("applied");
    expect((await statusOf(ws))[p.sum]).toEqual({ ...ok(a), state: "deleted" });
    expect((await statusOf(ws))[p.latest]).toEqual({ ...ok(a), state: "deleted" });
  });

  it("follows a database deleted, or made Private, with the page it's in", async () => {
    const { ws, owner, a, b, p } = await workspace();
    const [folder, inner] = [id("pg"), id("pg")];
    await upload(owner, [
      { op: "PUT", table: "page", id: folder, data: { workspace_id: ws, parent_id: null, sort_key: "a", title: folder, scope: "workspace" } },
      { op: "PUT", table: "page", id: inner, data: { workspace_id: ws, parent_id: folder, sort_key: "a", title: inner, scope: "workspace" } },
      { op: "PATCH", table: "page", id: b, data: { parent_id: inner } },
      { op: "PATCH", table: "page", id: folder, data: { trashed_at: "2026-12-10T00:00:00Z" } },
    ]);
    expect((await statusOf(ws))[p.sum]?.state).toBe("ok");
    expect((await upload(owner, [{ op: "DELETE", table: "page", id: folder }]))[0]!.status).toBe("applied");
    expect((await statusOf(ws))[p.sum]).toEqual({ ...ok(a), state: "deleted" });

    const w = await workspace();
    const home = id("pg");
    await upload(w.owner, [
      { op: "PUT", table: "page", id: home, data: { workspace_id: w.ws, parent_id: null, sort_key: "a", title: home, scope: "workspace" } },
      { op: "PATCH", table: "page", id: w.a, data: { parent_id: home } },
      { op: "PATCH", table: "page", id: w.b, data: { parent_id: home } },
    ]);
    expect(Object.keys(await statusOf(w.ws))).not.toEqual([]);
    expect((await upload(w.owner, [{ op: "PATCH", table: "page", id: home, data: { scope: "private" } }]))[0]!.status).toBe("applied");
    expect(await statusOf(w.ws)).toEqual({});
  });

  it("drops a property's status with the property, and computes nothing for a workspace with no databases", async () => {
    const { ws, a, p } = await workspace();
    await pool.query("DELETE FROM app.database_property WHERE id = $1", [p.f]);
    expect(p.f in (await statusOf(ws))).toBe(false);
    const empty = id("w");
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [empty]);
    await refreshGraphStatus(pool as never as Parameters<typeof refreshGraphStatus>[0], [empty]);
    expect(await statusOf(empty)).toEqual({});
    expect((await statusOf(ws))[p.sum]).toEqual(ok(a));
  });
});

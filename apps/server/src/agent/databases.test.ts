import { testDatabase } from "@workspace/db/testing";
import type { AgentNote } from "@workspace/tokens";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { listActivity } from "./activity.ts";
import { MAX_TABLE_COLUMNS, MAX_TABLE_ROWS } from "./table.ts";
import { callerOf, createDatabase, createPage, createRow, getDatabase, getRows, listPages, previewDatabase, SHOWN_ROWS, ToolError, trashPage, type Caller, type ToolDeps } from "./tools.ts";

/**
 * A database made whole from a title and a CSV (decision 0158), through the real upload path and read back with the
 * tools a model reads with: all or none, once for one key, as the person, and just what its preview showed.
 */
const db = await testDatabase();
const pool = db.pool;
const deps: ToolDeps = { pool, bodies: undefined };
const CHAT: AgentNote = { via: "chat", key: "c_databases" };
const CSV = "Name,City,Joined,Active,Score\nAda,Oslo,2026-01-05,yes,3\nBo,\"Bergen, Vest\",2026-02-01,no,4.5\nCy,,2026-03-09,yes,\nDi,Oslo,,no,-2";
let n = 0;
let keys = 0;
const key = () => `key_${++keys}_${"k".repeat(8)}`;

afterAll(() => db.drop());

async function world() {
  const ws = `w_dbs_${++n}`;
  const people = { ann: `ann_d${n}`, ben: `ben_d${n}`, gus: `gus_d${n}` };
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Tables')", [ws]);
  for (const [who, id] of Object.entries(people)) {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', true)`, [id, who]);
    await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2)", [id, who]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, id, who === "ann" ? "owner" : who === "gus" ? "guest" : "member"]);
  }
  const caller = (userId: string, over: Partial<Omit<Caller, "role">> = {}) => callerOf(pool, { userId, workspaceId: ws, level: "trash", agent: CHAT, privateAllowed: true, ...over });
  const page = async (by: string, over: Record<string, unknown> = {}) => (await createPage(deps, await caller(by), { title: "Plan", markdown: "", idempotencyKey: key(), ...over })).pageId;
  return { ws, ...people, caller, page };
}
async function refused(promise: Promise<unknown>, code: ToolError["code"], message?: RegExp) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ToolError);
  expect((error as ToolError).code).toBe(code);
  if (message !== undefined) expect((error as ToolError).message).toMatch(message);
  return error as ToolError;
}
/** Everything in a workspace that making a database writes: nothing of it may be left after a refusal. */
const counts = async (ws: string) =>
  (
    await pool.query(
      `SELECT (SELECT count(*)::int FROM app.page WHERE workspace_id = $1) AS pages, (SELECT count(*)::int FROM app.database_property WHERE workspace_id = $1) AS properties,
        (SELECT count(*)::int FROM app.database_view WHERE workspace_id = $1) AS views, (SELECT count(*)::int FROM app.row_values WHERE workspace_id = $1) AS "values",
        (SELECT count(*)::int FROM app.agent_action WHERE workspace_id = $1) AS actions`,
      [ws],
    )
  ).rows[0] as { pages: number; properties: number; views: number; values: number; actions: number };
/** The whole database as the tools read it, with cells by property name and options by name. */
async function contents(caller: Caller, databaseId: string) {
  const { database, properties } = await getDatabase(deps, caller, { databaseId });
  const rows: Array<{ title: string; cells: Record<string, unknown> }> = [];
  for (let cursor: string | null | undefined; cursor !== null; ) {
    const read = await getRows(deps, caller, { databaseId, cursor, limit: 100 });
    for (const r of read.rows) rows.push({ title: r.title, cells: Object.fromEntries(Object.entries(r.cells).map(([id, v]) => { const p = properties.find((x) => x.id === id)!; return [p.name, p.options?.find((o) => o.id === v)?.name ?? v]; })) });
    cursor = read.next;
  }
  return { title: database.title, columns: properties.map((p) => [p.name, p.type]), rows };
}

describe("positive", () => {
  it("makes the page, columns, a table view and every row in order, as the preview showed, recorded once", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const { preview, hash } = await previewDatabase(deps, ben, { title: " People ", csv: CSV });
    expect(preview).toEqual({
      parent: null,
      private: false,
      title: "People",
      table: {
        titleColumn: "Name",
        columns: [{ name: "City", type: "text" }, { name: "Joined", type: "date" }, { name: "Active", type: "checkbox" }, { name: "Score", type: "number", format: "plain" }],
        rows: [{ title: "Ada", values: ["Oslo", "2026-01-05", true, 3] }, { title: "Bo", values: ["Bergen, Vest", "2026-02-01", false, 4.5] }, { title: "Cy", values: [null, "2026-03-09", true, null] }, { title: "Di", values: ["Oslo", null, false, -2] }],
        count: 4,
      },
    });
    expect(await counts(w.ws)).toEqual({ pages: 0, properties: 0, views: 0, values: 0, actions: 0 });
    const { databaseId } = await createDatabase(deps, ben, { title: " People ", csv: CSV, hash, idempotencyKey: key() });
    expect(await contents(ben, databaseId)).toEqual({
      title: "People",
      columns: [["City", "text"], ["Joined", "date"], ["Active", "checkbox"], ["Score", "number"]],
      rows: [
        { title: "Ada", cells: { City: "Oslo", Joined: "2026-01-05", Active: true, Score: 3 } },
        { title: "Bo", cells: { City: "Bergen, Vest", Joined: "2026-02-01", Active: false, Score: 4.5 } },
        { title: "Cy", cells: { Joined: "2026-03-09", Active: true } },
        { title: "Di", cells: { City: "Oslo", Active: false, Score: -2 } },
      ],
    });
    expect(await counts(w.ws)).toEqual({ pages: 5, properties: 4, views: 1, values: 4, actions: 1 });
    expect((await pool.query("SELECT view FROM app.database_view WHERE database_id = $1", [databaseId])).rows[0].view).toMatchObject({ databaseId, name: "Table", type: "table", filters: [], hiddenPropertyIds: [] });
    // Once in the activity list, not a line for each row.
    expect((await listActivity(pool, { workspaceId: w.ws, userId: w.ben }, null, null)).actions).toMatchObject([{ action: "create_database", via: "chat", page: { id: databaseId, title: "People" } }]);
    expect((await pool.query("SELECT detail, created_by FROM app.agent_action a JOIN app.page p ON p.id = a.page_id WHERE p.id = $1", [databaseId])).rows).toEqual([{ detail: { rows: 4, columns: 4 }, created_by: w.ben }]);
  });

  it("goes under a page, after what is there, and in Private where that is asked for or its page is", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const parentId = await w.page(w.ann);
    const first = await w.page(w.ann, { parentId });
    const under = await createDatabase(deps, ben, { parentId, title: "Under", csv: CSV, idempotencyKey: key() });
    expect((await listPages(deps, ben, { parentId })).pages.map((p) => [p.id, p.kind])).toEqual([[first, "page"], [under.databaseId, "database"]]);
    const mine = await w.page(w.ben, { private: true });
    for (const place of [{ private: true }, { parentId: mine }, { parentId: mine, private: true }]) {
      expect((await previewDatabase(deps, ben, { title: "Mine", csv: CSV, ...place })).preview).toMatchObject({ private: true, parent: "parentId" in place ? { id: mine } : null });
      const { databaseId } = await createDatabase(deps, ben, { title: "Mine", csv: CSV, idempotencyKey: key(), ...place });
      // Every part of it is the person's alone.
      for (const sql of ["SELECT scope FROM app.page WHERE id = $1 OR parent_id = $1", "SELECT scope FROM app.database_property WHERE database_id = $1", "SELECT scope FROM app.database_view WHERE database_id = $1", "SELECT scope FROM app.row_values WHERE database_id = $1"]) {
        const { rows } = await pool.query<{ scope: string }>(sql, [databaseId]);
        expect(rows.length).toBeGreaterThan(0);
        expect(new Set(rows.map((r) => r.scope))).toEqual(new Set(["private"]));
      }
      await refused(getDatabase(deps, await w.caller(w.ann), { databaseId }), "not_found");
    }
  });

  it("the database works as any other: a row can be added, and the trash takes its rows with it", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const { databaseId } = await createDatabase(deps, ben, { title: "Tasks", csv: "Task,Status\nWrite,To do\nRead,Done", idempotencyKey: key() });
    const { properties } = await getDatabase(deps, ben, { databaseId });
    expect(properties).toMatchObject([{ name: "Status", type: "select", options: [{ name: "To do" }, { name: "Done" }] }]);
    await createRow(deps, ben, { databaseId, title: "Rest", cells: { [properties[0]!.id]: properties[0]!.options![1]!.id }, idempotencyKey: key() });
    expect((await contents(ben, databaseId)).rows.map((r) => [r.title, r.cells["Status"]])).toEqual([["Write", "To do"], ["Read", "Done"], ["Rest", "Done"]]);
    await trashPage(deps, ben, { pageId: databaseId, idempotencyKey: key() });
    await refused(getRows(deps, ben, { databaseId }), "not_found");
  });

  it("shows the first rows and counts them all, and cuts only what is shown of a long value", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const long = `${"x".repeat(298)}🗼${"y".repeat(500)}`;
    const csv = ["Name,Note", ...Array.from({ length: SHOWN_ROWS + 2 }, (_, i) => `N${i},${long}`)].join("\n");
    const { preview, hash } = await previewDatabase(deps, ben, { title: "Long", csv });
    expect([preview.table.rows.length, preview.table.count]).toEqual([SHOWN_ROWS, SHOWN_ROWS + 2]);
    // Not in the middle of a character.
    expect(preview.table.rows[0]!.values[0]).toBe(`${"x".repeat(298)}…`);
    const { databaseId } = await createDatabase(deps, ben, { title: "Long", csv, hash, idempotencyKey: key() });
    expect((await contents(ben, databaseId)).rows[0]!.cells["Note"]).toBe(long);
  });
});

describe("negative", () => {
  it("refuses a reader, a guest, no title, no key, and a table it can't read, leaving nothing", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const good = { title: "T", csv: CSV, idempotencyKey: key() };
    for (const run of [createDatabase, previewDatabase]) {
      await refused(run(deps, await w.caller(w.ben, { level: "read" }), good), "level");
      await refused(run(deps, await w.caller(w.gus), good), "invalid", /guests can't make databases/);
      for (const title of ["", "  ", undefined, 5, "two\nlines"]) await refused(run(deps, ben, { ...good, title }), "invalid", /title/);
      for (const csv of ["", undefined, "Name,City\nAnn,1,2"]) await refused(run(deps, ben, { ...good, csv }), "invalid");
    }
    await refused(createDatabase(deps, ben, { ...good, idempotencyKey: "short" }), "invalid", /idempotency key/);
    expect(await counts(w.ws)).toEqual({ pages: 0, properties: 0, views: 0, values: 0, actions: 0 });
  });

  it("refuses a place it can't go: a database, a page of others' or trashed, Private where not allowed or under a shared page", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const shared = await w.page(w.ann);
    const hers = await w.page(w.ann, { private: true });
    const gone = await w.page(w.ann);
    await trashPage(deps, await w.caller(w.ann), { pageId: gone, idempotencyKey: key() });
    const { databaseId } = await createDatabase(deps, ben, { title: "T", csv: CSV, idempotencyKey: key() });
    const before = await counts(w.ws);
    const said = [];
    for (const run of [createDatabase, previewDatabase]) {
      const at = (place: object, caller = ben) => run(deps, caller, { title: "T", csv: CSV, idempotencyKey: key(), ...place });
      await refused(at({ parentId: databaseId }), "invalid", /a database goes under a page/);
      await refused(at({ parentId: shared, private: true }), "invalid", /a database under a workspace page isn't private/);
      await refused(at({ private: "yes" }), "invalid", /true or false/);
      await refused(at({ private: true }, await w.caller(w.ben, { privateAllowed: false })), "invalid", /a database can't be made in Private here/);
      for (const parentId of [hers, gone, "p_nothing", "", 5]) said.push((await refused(at({ parentId }), "not_found")).message);
    }
    // The same words for all, so none tells which pages exist.
    expect(new Set(said).size).toBe(1);
    expect(await counts(w.ws)).toEqual(before);
  });

  it("refuses a table read otherwise than it was shown, and a hash of anything else", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const { hash } = await previewDatabase(deps, ben, { title: "T", csv: CSV });
    for (const [csv, h] of [[CSV.replace("Oslo", "Bodø"), hash], [CSV, null], [CSV, ""], [CSV, `${hash}0`]]) await refused(createDatabase(deps, ben, { title: "T", csv, hash: h, idempotencyKey: key() }), "changed", /read differently/);
    expect((await counts(w.ws)).pages).toBe(0);
  });

  it("refuses the same key with another table, title or place, adding nothing to the first", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const idempotencyKey = key();
    const parentId = await w.page(w.ben);
    const { databaseId } = await createDatabase(deps, ben, { title: "T", csv: "Name,City", idempotencyKey });
    const before = await counts(w.ws);
    for (const other of [{ csv: CSV }, { title: "U" }, { parentId }, { private: true }]) await refused(createDatabase(deps, ben, { title: "T", csv: "Name,City", idempotencyKey, ...other }), "invalid", /used for another change/);
    expect(await counts(w.ws)).toEqual(before);
    expect((await contents(ben, databaseId)).rows).toEqual([]);
  });

  it("isn't put where others see it once the page it was first for is one of the person's Private pages", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const [mine, hers] = [await w.page(w.ben, { private: true }), await w.page(w.ann, { private: true })];
    await refused(createDatabase(deps, ben, { title: "T", csv: CSV, from: mine, idempotencyKey: key() }), "invalid", /this table was for is one of your Private pages now/);
    // Another's Private page isn't told of.
    await createDatabase(deps, ben, { title: "T", csv: CSV, from: hers, idempotencyKey: key() });
    await createDatabase(deps, ben, { title: "T", csv: CSV, from: mine, private: true, idempotencyKey: key() });
  });

  it("leaves nothing behind when the last of its writes is refused", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    // Storage refuses a row's values where the row has some already: the last row's id is taken, as by a clash.
    const idempotencyKey = key();
    const first = await createDatabase(deps, ben, { title: "T", csv: CSV, idempotencyKey });
    const last = (await getRows(deps, ben, { databaseId: first.databaseId })).rows.at(-1)!.id;
    await pool.query("DELETE FROM app.page WHERE workspace_id = $1 AND id <> $2", [w.ws, last]);
    await pool.query("DELETE FROM app.write_ledger WHERE user_id = $1", [w.ben]);
    await pool.query("DELETE FROM app.agent_action WHERE workspace_id = $1", [w.ws]);
    // Deleting its database took the row too: it stands in as a page of that id.
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ($1, $2, 'z', 'In the way')", [last, w.ws]);
    await refused(createDatabase(deps, ben, { title: "T", csv: CSV, idempotencyKey }), "invalid");
    expect(await counts(w.ws)).toEqual({ pages: 1, properties: 0, views: 0, values: 0, actions: 0 });
  });
});

describe("edge cases", () => {
  it("one key makes one: sent again, after a move, a rename or the trash, or twice at once", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const asked = { title: "T", csv: CSV, idempotencyKey: key() };
    const { databaseId } = await createDatabase(deps, ben, asked);
    const once = await counts(w.ws);
    expect(await createDatabase(deps, ben, asked)).toEqual({ databaseId });
    await pool.query("UPDATE app.page SET sort_key = 'zz', title = 'Renamed' WHERE id = $1", [databaseId]);
    expect(await createDatabase(deps, ben, asked)).toEqual({ databaseId });
    await trashPage(deps, ben, { pageId: databaseId, idempotencyKey: key() });
    expect(await createDatabase(deps, ben, asked)).toEqual({ databaseId });
    expect(await counts(w.ws)).toEqual({ ...once, actions: 2 });
    const together = { title: "Two at once", csv: CSV, idempotencyKey: key() };
    const all = await Promise.all(Array.from({ length: 4 }, () => createDatabase(deps, ben, together)));
    expect(new Set(all.map((a) => a.databaseId)).size).toBe(1);
    expect(await counts(w.ws)).toEqual({ pages: once.pages * 2, properties: 8, views: 2, values: 8, actions: 3 });
  });

  it("sent twice at once, with a page added between: the second finds the first's", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const asked = { title: "T", csv: CSV, idempotencyKey: key() };
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let first: { databaseId: string } | null = null;
    let raced = false;
    const spy = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
      // As the second looks for its place, the first is made whole, and then another page goes in.
      if (!raced && typeof args[0] === "string" && args[0].includes("max(sort_key")) {
        raced = true;
        first = await createDatabase(deps, ben, asked);
        await query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ($1, $2, 'zzzz', 'Between')", [`p_between_${n}`, w.ws]);
      }
      return query(...args);
    }) as unknown as typeof pool.query);
    const second = await createDatabase(deps, ben, asked).finally(() => spy.mockRestore());
    expect(raced).toBe(true);
    expect(second).toEqual(first);
    expect((await counts(w.ws)).pages).toBe(6);
  });

  it("a retry finds the first though the table would be read otherwise now, or its page is gone", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const parentId = await w.page(w.ben);
    const { hash } = await previewDatabase(deps, ben, { parentId, title: "T", csv: CSV });
    const asked = { parentId, title: "T", csv: CSV, idempotencyKey: key() };
    const { databaseId } = await createDatabase(deps, ben, { ...asked, hash });
    // The hash an older server gave, which this one doesn't make of the same CSV.
    expect(await createDatabase(deps, ben, { ...asked, hash: "0".repeat(64) })).toEqual({ databaseId });
    await trashPage(deps, ben, { pageId: parentId, idempotencyKey: key() });
    expect(await createDatabase(deps, ben, { ...asked, hash })).toEqual({ databaseId });
  });

  it("two people with the same key and table each make their own", async () => {
    const w = await world();
    const asked = { title: "T", csv: CSV, idempotencyKey: key() };
    const [a, b] = [await createDatabase(deps, await w.caller(w.ann), asked), await createDatabase(deps, await w.caller(w.ben), asked)];
    expect(a.databaseId).not.toBe(b.databaseId);
  });

  it("takes columns with no rows, a list with no other columns, and values in other scripts", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const make = async (csv: string) => contents(ben, (await createDatabase(deps, ben, { title: "表 🗼", csv, idempotencyKey: key() })).databaseId);
    expect(await make("Company,Role")).toEqual({ title: "表 🗼", columns: [["Role", "text"]], rows: [] });
    expect(await make("Fruit\nApple\nPear")).toEqual({ title: "表 🗼", columns: [], rows: [{ title: "Apple", cells: {} }, { title: "Pear", cells: {} }] });
    expect(await make("名前,都市\n山田,東京\n,")).toEqual({ title: "表 🗼", columns: [["都市", "text"]], rows: [{ title: "山田", cells: { 都市: "東京" } }, { title: "", cells: {} }] });
  });

  it("the largest table, in a workspace with thousands of pages, is made in order and in good time", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) SELECT 'p_big_' || $1 || '_' || i, $1, 'a' || lpad(i::text, 6, '0'), 'Page ' || i FROM generate_series(1, 5000) i", [w.ws]);
    const csv = [Array.from({ length: MAX_TABLE_COLUMNS }, (_, c) => `Col ${c}`).join(","), ...Array.from({ length: MAX_TABLE_ROWS }, (_, r) => Array.from({ length: MAX_TABLE_COLUMNS }, (_, c) => `r${r} c${c}`).join(","))].join("\n");
    const start = performance.now();
    const { databaseId } = await createDatabase(deps, ben, { title: "Big", csv, idempotencyKey: key() });
    const ms = performance.now() - start;
    const made = await contents(ben, databaseId);
    expect(made.rows.map((r) => r.title)).toEqual(Array.from({ length: MAX_TABLE_ROWS }, (_, r) => `r${r} c0`));
    expect(made.rows.every((r, i) => Object.keys(r.cells).length === MAX_TABLE_COLUMNS - 1 && r.cells["Col 19"] === `r${i} c19`)).toBe(true);
    // It holds the workspace's lock, so others wait for it. About a second here; the limit allows for a busy machine.
    expect(ms).toBeLessThan(10_000);
  });

  it("the preview is the truth: for any table that has one, the database holds exactly what it showed", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const value = fc.oneof(
      fc.constantFrom("", "yes", "no", "5", "4.50", "45%", "2026-01-05", "2026-01-05 10:00", "2026-01-05T10:00:00Z", "2026-02-30", "https://example.test/x", "https://", "To do", "Done", "=1+1", "-0", "1e5", "$5"),
      fc.string({ unit: "grapheme", maxLength: 8 }).map((s) => s.replaceAll("\0", "")),
    );
    const column = fc.tuple(fc.constantFrom("Status", "Name", "Name", "done", "version", "Zip", ""), fc.array(value, { minLength: 5, maxLength: 5 }), fc.boolean()).map(([name, values, same]) => ({ name, values: same ? values.map(() => values[0]!) : values }));
    const q = (v: string) => `"${v.replaceAll('"', '""')}"`;
    await fc.assert(
      fc.asyncProperty(fc.array(column, { minLength: 1, maxLength: 4 }), async (columns) => {
        const csv = [columns.map((c) => q(c.name)).join(","), ...[0, 1, 2, 3, 4].map((r) => columns.map((c) => q(c.values[r]!)).join(","))].join("\n");
        const shown = await previewDatabase(deps, ben, { title: "Any", csv }).catch((error: unknown) => {
          expect(error).toBeInstanceOf(ToolError);
          return null;
        });
        if (shown === null) return;
        // Never refused now for what is in it.
        const { databaseId } = await createDatabase(deps, ben, { title: "Any", csv, hash: shown.hash, idempotencyKey: key() });
        const made = await contents(ben, databaseId);
        const { table } = shown.preview;
        expect(made.columns).toEqual(table.columns.map((c) => [c.name, c.type]));
        expect(made.rows).toEqual(table.rows.map((r) => ({ title: r.title, cells: Object.fromEntries(r.values.flatMap((v, i) => (v === null ? [] : [[table.columns[i]!.name, v]]))) })));
      }),
      { numRuns: 60 },
    );
  }, 60_000);

  it("a failure of the server itself isn't taken for a refusal", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    // Only the upload's own connection: a query on the pool asks for one with a callback.
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    const spy = vi.spyOn(pool, "connect").mockImplementation(((...args: unknown[]) => (args.length === 0 ? Promise.reject(new Error("no connection")) : connect(...args))) as typeof pool.connect);
    await expect(createDatabase(deps, ben, { title: "T", csv: CSV, idempotencyKey: key() })).rejects.toThrow("no connection");
    spy.mockRestore();
    // Someone else's page still goes in beside it: nothing was left locked.
    const op = { op: "PUT", table: "page", id: `p_after_${n}`, data: { workspace_id: w.ws, parent_id: null, scope: "workspace", title: "After", sort_key: "b", kind: "page" } } as const;
    expect((await applyUpload(pool, w.ann, { installId: "after", ops: [{ ...op, opId: "after.1", createdAt: Date.now(), hash: hashOp(op) } as Op] })).results[0]!.status).toBe("applied");
  });
});

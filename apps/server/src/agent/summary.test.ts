import { testDatabase, type TestDatabase } from "@workspace/db/testing";
import { exactTotal } from "@workspace/formula";
import type { Property } from "@workspace/schema";
import { numberStyle } from "@workspace/schema/numbers";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callerOf, getPage, getRows, listPages, MAX_GROUPS, MAX_LIST, MAX_LIST_CHARS, summarizeRows, ToolError, type Caller, type ToolDeps } from "./tools.ts";

/**
 * What a database's rows come to, and lists of rows that say how many there are (decision 0163): asked for the sum of
 * a hundred rows, chat was given fifty of them and added those up.
 */
let db: TestDatabase;
let pool: pg.Pool;
let deps: ToolDeps;
let n = 0;
beforeAll(async () => {
  db = await testDatabase();
  pool = db.pool;
  deps = { pool, bodies: undefined };
}, 60_000);
afterAll(async () => {
  await db.drop();
});

type Cells = Record<string, unknown>;
const prop = (name: string, type: string, extra: object = {}) => ({ name, type, version: 0, deletedAt: null, ...extra }) as unknown as Omit<Property, "id">;
const INCOME = prop("Income", "number", { format: "plain" });
const STATUS = prop("Status", "select", { options: [{ id: "o_a", name: "Open", color: "gray" }, { id: "o_b", name: "Done", color: "green" }] });

/** A workspace with an owner, a member and a guest, and one database; properties' ids are their keys. */
async function world(properties: Record<string, Omit<Property, "id">>, rows: Array<Cells | null>, { scope = "workspace" } = {}) {
  const ws = `w_sum_${++n}`;
  const [ann, ben, gus] = [`ann${n}`, `ben${n}`, `gus${n}`];
  const databaseId = `db_${n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Sums')", [ws]);
  for (const id of [ann, ben, gus]) await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [id]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest')", [ws, ann, ben, gus]);
  const owner = scope === "private" ? ann : null;
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, scope, owner_id) VALUES ($1, $2, 'Customers', 'a', 'database', $3, $4)", [databaseId, ws, scope, owner]);
  let at = 0;
  for (const [id, property] of Object.entries(properties)) {
    await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, owner_id, position, property) VALUES ($1, $2, $3, $4, $5, $6, $7)", [`${id}_${n}`, databaseId, ws, scope, owner, `a${at++}`, JSON.stringify({ ...property, id: `${id}_${n}` })]);
  }
  const ids = rows.map((_, i) => `r_${n}_${String(i).padStart(6, "0")}`);
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, parent_id, scope, owner_id) SELECT id, $2, 'Row', id, 'row', $3, $4, $5 FROM unnest($1::text[]) id", [ids, ws, databaseId, scope, owner]);
  const filled = rows.flatMap((cells, i) => (cells === null ? [] : [{ id: ids[i]!, cells: JSON.stringify(Object.fromEntries(Object.entries(cells).map(([k, v]) => [`${k}_${n}`, v]))) }]));
  await pool.query("INSERT INTO app.row_values (id, database_id, workspace_id, scope, owner_id, cells) SELECT t.id, $3, $4, $5, $6, t.cells::jsonb FROM unnest($1::text[], $2::text[]) AS t(id, cells)", [filled.map((f) => f.id), filled.map((f) => f.cells), databaseId, ws, scope, owner]);
  const caller = (userId: string, over: Partial<Omit<Caller, "role">> = {}) => callerOf(pool, { userId, workspaceId: ws, level: "read", agent: { via: "chat", key: "c" }, privateAllowed: true, ...over });
  return { ws, ann, ben, gus, databaseId, ids, me: await caller(ben), caller, id: (key: string) => `${key}_${n}` };
}
const refused = async (promise: Promise<unknown>, code: ToolError["code"], message: RegExp) => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ToolError);
  expect([(error as ToolError).code, (error as ToolError).message]).toEqual([code, expect.stringMatching(message)]);
};

describe("positive", () => {
  it("adds up every row of a table longer than any list, with its average, lowest and highest", async () => {
    const w = await world({ income: INCOME }, Array.from({ length: 250 }, (_, i) => ({ income: 1_000 + i })));
    expect(await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income" })).toEqual({
      database: { id: w.databaseId, title: "Customers" },
      covers: "Every row of the database that this person may read, whatever filter they have on. Give these figures as they are.",
      property: { id: w.id("income"), name: "Income", type: "number", format: "plain" },
      all: { rows: 250, filled: 250, empty: 0, sum: 281_125, average: 1_124.5, lowest: 1_000, highest: 1_249 },
    });
  });

  it("writes the figures out as the person's tables do, beside the plain numbers, for all rows and for each group", async () => {
    const w = await world({ income: INCOME, status: STATUS }, [{ income: 5_000_000.5, status: "o_b" }, { income: 627_999, status: "o_b" }, { income: 1_000, status: "o_a" }]);
    const found = await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income", groupBy: "Status" }, numberStyle("en-US"));
    expect(found.writing).toMatch(/copy them from there exactly.*tool's input, use the plain numbers/);
    expect(found.all).toMatchObject({ rows: 3, sum: 5_628_999.5, written: { rows: "3", filled: "3", empty: "0", sum: "5,628,999.5", average: "1,876,333.17", lowest: "1,000", highest: "5,000,000.5" } });
    expect(found.groups!.map((g) => [g.value, g.sum, g.written!["sum"]])).toEqual([["Done", 5_627_999.5, "5,627,999.5"], ["Open", 1_000, "1,000"]]);
    const german = await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income" }, numberStyle("de-DE"));
    expect([german.all.sum, german.all.written!["sum"], german.all.written!["average"]]).toEqual([5_628_999.5, "5.628.999,5", "1.876.333,17"]);
  });

  it("counts rows when no property is named", async () => {
    const w = await world({ income: INCOME }, [{ income: 1 }, null, {}]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId })).all).toEqual({ rows: 3 });
  });

  it("does the same for each value of another property, the most rows first, named as people see them", async () => {
    const w = await world({ income: INCOME, status: STATUS }, [{ income: 10, status: "o_a" }, { income: 20, status: "o_b" }, { income: 40, status: "o_b" }, { status: "o_b" }, { income: 5 }, { income: 6 }]);
    const found = await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: w.id("income"), groupBy: "status" });
    expect(found.groupedBy).toEqual({ id: w.id("status"), name: "Status", type: "select" });
    expect(found.groups).toEqual([
      { value: "Done", rows: 3, filled: 2, empty: 1, sum: 60, average: 30, lowest: 20, highest: 40 },
      { value: null, rows: 2, filled: 2, empty: 0, sum: 11, average: 5.5, lowest: 5, highest: 6 },
      { value: "Open", rows: 1, filled: 1, empty: 0, sum: 10, average: 10, lowest: 10, highest: 10 },
    ]);
    expect(found.all).toMatchObject({ rows: 6, sum: 81 });
    expect(found.moreGroups).toBeUndefined();
  });

  it("gives dates their first and last, boxes how many are ticked, and other types how many are filled", async () => {
    const w = await world({ day: prop("Day", "date"), done: prop("Done", "checkbox"), who: prop("Who", "person"), tags: prop("Tags", "multiSelect", { options: [] }) }, [
      { day: "2026-03-01", done: true, who: "ann", tags: ["x"] },
      { day: "2025-12-31", done: false, tags: [] },
      { done: true, who: null },
      null,
    ]);
    const all = async (property: string) => (await summarizeRows(deps, w.me, { databaseId: w.databaseId, property })).all;
    expect(await all("Day")).toEqual({ rows: 4, filled: 2, empty: 2, earliest: "2025-12-31", latest: "2026-03-01" });
    expect(await all("Done")).toEqual({ rows: 4, checked: 2, unchecked: 2 });
    expect(await all("Who")).toEqual({ rows: 4, filled: 1, empty: 3 });
    expect(await all("Tags")).toEqual({ rows: 4, filled: 1, empty: 3 });
  });

  it("lists a hundred rows and pages at a time, as the tools say, with how many rows there are and that there are more", async () => {
    const w = await world({ income: INCOME }, Array.from({ length: 101 }, (_, i) => ({ income: i })));
    const first = await getRows(deps, w.me, { databaseId: w.databaseId });
    expect([first.rows.length, first.total, first.note]).toEqual([MAX_LIST, 101, expect.stringContaining("only some of the rows")]);
    const rest = await getRows(deps, w.me, { databaseId: w.databaseId, cursor: first.next });
    expect([rest.rows.map((r) => r.id), rest.total, rest.next]).toEqual([[w.ids[100]], 101, null]);
    // The last list isn't all of them either, and says there are no more: asked again without a cursor, it would start over.
    expect(rest.note).toMatch(/last of the rows.*Don't call get_rows again/);
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) SELECT $1 || '_p' || i, $1, 'P', 'b' || lpad(i::text, 4, '0') FROM generate_series(1, 120) i", [w.ws]);
    expect((await listPages(deps, w.me, {})).pages).toHaveLength(MAX_LIST);
  });
});

describe("negative", () => {
  it("refuses a property that isn't there, was deleted, or is one of two of that name, and one that isn't words", async () => {
    const w = await world({ a: prop("Cost", "number"), b: prop("cost ", "number"), gone: { ...prop("Old", "number"), deletedAt: "2026-01-01T00:00:00.000Z" } as never }, [{ a: 1 }]);
    const ask = (input: object) => summarizeRows(deps, w.me, { databaseId: w.databaseId, ...input });
    await refused(ask({ property: "Income" }), "invalid", /no property called that/);
    await refused(ask({ property: "Old" }), "invalid", /no property called that/);
    await refused(ask({ property: w.id("gone") }), "invalid", /no property called that/);
    await refused(ask({ property: "Cost" }), "invalid", /more than one property/);
    await refused(ask({ property: 5 }), "invalid", /by its id or its name/);
    await refused(ask({ groupBy: "Income" }), "invalid", /no property called that/);
    expect((await ask({ property: w.id("b") })).all.filled).toBe(0);
  });

  it("refuses what is worked out on devices, and groups of what has many values", async () => {
    const w = await world({ f: prop("Total", "formula"), r: prop("Linked", "relation"), u: prop("Rolled", "rollup"), who: prop("Who", "person") }, [{}]);
    for (const property of ["Total", "Linked", "Rolled"]) await refused(summarizeRows(deps, w.me, { databaseId: w.databaseId, property }), "invalid", /worked out on people's devices/);
    for (const groupBy of ["Total", "Linked", "Who"]) await refused(summarizeRows(deps, w.me, { databaseId: w.databaseId, groupBy }), "invalid", /can be grouped by/);
  });

  it("tells nobody of a database they can't open: a guest, another workspace, and a Private one", async () => {
    const w = await world({ income: INCOME }, [{ income: 7 }], { scope: "private" });
    const other = await world({ income: INCOME }, [{ income: 7 }]);
    const ask = (caller: Caller, databaseId = w.databaseId) => summarizeRows(deps, caller, { databaseId, property: "Income" });
    expect((await ask(await w.caller(w.ann))).all.sum).toBe(7);
    await refused(ask(await w.caller(w.ann, { privateAllowed: false })), "not_found", /can't be reached/);
    await refused(ask(w.me), "not_found", /can't be reached/);
    await refused(ask(w.me, other.databaseId), "not_found", /can't be reached/);
    await refused(ask(await other.caller(other.gus), other.databaseId), "not_found", /can't be reached/);
    await refused(ask(other.me, other.ids[0]), "not_found", /can't be reached/);
  });
});

describe("edge cases", () => {
  it("comes to what a table's own total does (decision 0172), to the last digit it writes, for awkward numbers in any order", async () => {
    const style = numberStyle("en-US");
    const columns: number[][] = [
      [7.35, 0, 0, 0, 0, 0],
      [8.37, 0, 0, 0, 0, 0],
      [0.1, 0.2, -0.3, 1e-9],
      [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 1, 0.5],
      [1e21, 1, -1e21, 1e-7],
      Array.from({ length: 1_000 }, (_, i) => i / 3 + 0.1),
      [-12.345],
    ];
    const wrong: string[] = [];
    for (const [i, numbers] of columns.entries()) {
      const w = await world({ income: INCOME }, [...numbers.map((income) => ({ income })), null, {}]);
      const chat = (await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income" }, style)).all as { written: Record<string, string> };
      const table = exactTotal([...numbers].reverse());
      const [sum, average] = [style.cell(table.sum), style.average(table.average!)];
      // Postgres keeps 16 digits of an average, so past a thousand million million chat gives it without its decimals.
      const same = Math.abs(Number(average.replaceAll(",", ""))) > 1e15 ? chat.written["average"] === "4,503,599,627,370,496" : chat.written["average"] === average;
      if (chat.written["sum"] !== sum || !same) wrong.push(`${i}: ${chat.written["sum"]} ${chat.written["average"]} but ${sum} ${average}`);
    }
    expect(wrong).toEqual([]);
  });

  it("writes percentages, amounts, figures past what a number holds, and a group's own number, as cells are", async () => {
    const w = await world({ share: prop("Share", "number", { format: "percent" }), price: prop("Price", "number", { format: "currency" }), big: prop("Big", "number", { format: "plain" }) }, [
      { share: 0.255, price: 1_250, big: 9_007_199_254_740_991 },
      { share: 0.5, price: 1_250, big: 9_007_199_254_740_991 },
    ]);
    const ask = async (input: object) => summarizeRows(deps, w.me, { databaseId: w.databaseId, ...input }, numberStyle("en-US"));
    expect((await ask({ property: "Share" })).all.written).toMatchObject({ sum: "75.5%", average: "37.75%", lowest: "25.5%", highest: "50%" });
    const priced = await ask({ property: "Price", groupBy: "Price" });
    expect(priced.all.written).toMatchObject({ sum: "2,500.00", average: "1,250.00" });
    expect(priced.groups).toMatchObject([{ value: 1_250, written: { value: "1,250.00", rows: "2" } }]);
    expect((await ask({ property: "Big" })).all.written).toMatchObject({ sum: "18,014,398,509,481,982" });
  });

  it("writes only the figures there are: none for an empty column's average, and no numbers for a date", async () => {
    const w = await world({ income: INCOME, day: prop("Day", "date"), done: prop("Done", "checkbox") }, [{ day: "2026-03-01", done: true }]);
    const written = async (input: object) => (await summarizeRows(deps, w.me, { databaseId: w.databaseId, ...input }, numberStyle("en-US"))).all.written;
    expect(await written({ property: "Income" })).toEqual({ rows: "1", filled: "0", empty: "1", sum: "0" });
    expect(await written({ property: "Day" })).toEqual({ rows: "1", filled: "1", empty: "0" });
    expect(await written({ property: "Done" })).toEqual({ rows: "1", checked: "1", unchecked: "0" });
    expect(await written({})).toEqual({ rows: "1" });
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, groupBy: "Income" }, numberStyle("en-US"))).groups).toEqual([{ value: null, rows: 1, written: { rows: "1" } }]);
  });

  it("says nothing was there to add in a database with no rows, and in one with no values", async () => {
    const none = await world({ income: INCOME, status: STATUS }, []);
    expect(await summarizeRows(deps, none.me, { databaseId: none.databaseId, property: "income", groupBy: "Status" })).toMatchObject({ all: { rows: 0, filled: 0, empty: 0, sum: 0, average: null, lowest: null, highest: null }, groups: [] });
    expect(await getRows(deps, none.me, { databaseId: none.databaseId })).toEqual({ total: 0, next: null, rows: [] });
    const blank = await world({ income: INCOME }, [{ income: null }, {}, null]);
    expect((await summarizeRows(deps, blank.me, { databaseId: blank.databaseId, property: "Income" })).all).toEqual({ rows: 3, filled: 0, empty: 3, sum: 0, average: null, lowest: null, highest: null });
  });

  it("says a database read as a page is one, and which tools read it, rather than that it's empty", async () => {
    const w = await world({ income: INCOME }, [{ income: 1 }]);
    // Without the page service, which has nothing on a database.
    expect(await getPage(deps, w.me, { pageId: w.databaseId })).toEqual({ page: { id: w.databaseId, title: "Customers", kind: "database", parentId: null }, note: expect.stringMatching(/a database.*get_database.*get_rows.*summarize_rows/), markdown: "", blocks: [], lost: [] });
    await refused(getPage(deps, await w.caller(w.gus), { pageId: w.databaseId }), "not_found", /can't be reached/);
  });

  it("leaves rows in the trash out, of the figures and of the count", async () => {
    const w = await world({ income: INCOME }, [{ income: 1 }, { income: 10 }, { income: 100 }]);
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [w.ids[1]]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income" })).all).toMatchObject({ rows: 2, sum: 101 });
    expect((await getRows(deps, w.me, { databaseId: w.databaseId })).total).toBe(2);
  });

  it("adds decimals exactly, keeps 0 and negatives, and says a total past any number as text", async () => {
    const w = await world({ x: INCOME }, [{ x: 0.1 }, { x: 0.2 }, { x: 0 }, { x: -5 }, { x: 5 }]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income" })).all).toEqual({ rows: 5, filled: 5, empty: 0, sum: 0.3, average: 0.06, lowest: -5, highest: 5 });
    const huge = await world({ x: INCOME }, [{ x: 1e308 }, { x: 1e308 }]);
    const { sum, highest } = (await summarizeRows(deps, huge.me, { databaseId: huge.databaseId, property: "Income" })).all;
    expect([sum, highest]).toEqual([`2${"0".repeat(308)}`, `1${"0".repeat(308)}`]);
  });

  it("says what a percentage is, and how many values a change of type left behind", async () => {
    const w = await world({ x: prop("Share", "number", { format: "percent" }) }, [{ x: 0.25 }, { x: 0.5 }, {}]);
    await pool.query("UPDATE app.row_values SET unconverted = jsonb_build_object($2::text, 'about half') WHERE id = $1", [w.ids[2], w.id("x")]);
    const found = await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Share" });
    expect(found.all).toMatchObject({ filled: 2, empty: 1, sum: 0.75 });
    expect(found.note).toBe("These are parts of one: 0.25 is 25%. 1 of the rows without a value still show an old one in grey, from before the property's type or options were changed, which isn't counted.");
    const status = await world({ s: STATUS, x: INCOME }, [{ s: "o_a", x: 1 }, { x: 2 }]);
    await pool.query("UPDATE app.row_values SET unconverted = jsonb_build_object($2::text, 'Late') WHERE id = $1", [status.ids[1], status.id("s")]);
    const grouped = await summarizeRows(deps, status.me, { databaseId: status.databaseId, property: "Income", groupBy: "Status" });
    expect(grouped.note).toMatch(/^1 of the rows grouped under no value still show an old one in grey/);
    // Named once when a property is grouped by itself.
    expect((await summarizeRows(deps, status.me, { databaseId: status.databaseId, property: "Status", groupBy: "Status" })).note!.match(/in grey/g)).toHaveLength(1);
  });

  it("finds a property by its name whatever its case and spaces, and by an id before a name", async () => {
    const w = await world({ x: prop("Été ", "number") }, [{ x: 3 }]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: " e\u0301TE\u0301" })).all.sum).toBe(3);
    await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('named', $1, $2, 'workspace', 'z', $3)", [w.databaseId, w.ws, JSON.stringify({ ...prop(w.id("x"), "text"), id: "named" })]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: w.id("x") })).property!.name).toBe("Été ");
  });

  it("groups boxes never ticked with those unticked, blanks as one, and a deleted option without its id", async () => {
    const w = await world({ done: prop("Done", "checkbox"), t: prop("City", "text"), status: STATUS }, [{ done: true, t: "Oslo", status: "o_gone" }, { done: false, t: "" }, { t: null }, null]);
    const groups = async (groupBy: string) => (await summarizeRows(deps, w.me, { databaseId: w.databaseId, groupBy })).groups;
    expect(await groups("Done")).toEqual([{ value: false, rows: 3 }, { value: true, rows: 1 }]);
    expect(await groups("City")).toEqual([{ value: null, rows: 3 }, { value: "Oslo", rows: 1 }]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "City" })).all).toEqual({ rows: 4, filled: 1, empty: 3 });
    expect(await groups("Status")).toEqual([{ value: null, rows: 3 }, { value: "(an option that was deleted)", rows: 1 }]);
  });

  it("shows the largest fifty groups, says how many more there are, and cuts a long value on a character", async () => {
    const w = await world({ t: prop("City", "text") }, [...Array.from({ length: MAX_GROUPS + 2 }, (_, i) => ({ t: `c${i}` })), { t: "c7" }, { t: `${"x".repeat(198)}😀tail` }, { t: `${"x".repeat(198)}😀tail` }, { t: `${"x".repeat(198)}😀tail` }]);
    const found = await summarizeRows(deps, w.me, { databaseId: w.databaseId, groupBy: "City" });
    expect(found.groups).toHaveLength(MAX_GROUPS);
    expect(found.moreGroups).toBe(3);
    expect(found.groups!.slice(0, 2)).toEqual([{ value: `${"x".repeat(198)}😀…`, rows: 3 }, { value: "c7", rows: 2 }]);
    const even = await world({ t: prop("City", "text") }, Array.from({ length: MAX_GROUPS }, (_, i) => ({ t: `c${i}` })));
    expect((await summarizeRows(deps, even.me, { databaseId: even.databaseId, groupBy: "City" })).moreGroups).toBeUndefined();
  });

  it("keeps apart long texts that start the same", async () => {
    const start = "x".repeat(300);
    const w = await world({ t: prop("Notes", "text") }, [{ t: `${start}a` }, { t: `${start}b` }, { t: `${start}b` }, { t: "y".repeat(200) }]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, groupBy: "Notes" })).groups).toEqual([{ value: `${"x".repeat(199)}…`, rows: 2 }, { value: `${"x".repeat(199)}…`, rows: 1 }, { value: "y".repeat(200), rows: 1 }]);
  });

  it("orders dates with a time zone by when they are, groups them by day, and passes over one that isn't a date", async () => {
    const [first, last] = ["2026-03-02T01:00:00+09:00", "2026-03-01T23:00:00-05:00"];
    const w = await world({ day: prop("Day", "date") }, [{ day: last }, { day: "2026-03-02" }, { day: first }, { day: "2026-02-31" }]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Day" })).all).toMatchObject({ earliest: first, latest: last });
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, groupBy: "Day" })).groups).toEqual([{ value: "2026-03-02", rows: 2 }, { value: "2026-02-31", rows: 1 }, { value: "2026-03-01", rows: 1 }]);
  });

  it("keeps whole numbers past what JSON holds exactly as text", async () => {
    const w = await world({ x: INCOME }, [{ x: 9007199254740991 }, { x: 2 }]);
    expect((await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income" })).all).toMatchObject({ sum: "9007199254740993", highest: 9007199254740991 });
  });

  it("gives a guest a shared database's figures, and stops when the share does", async () => {
    const w = await world({ income: INCOME }, [{ income: 7 }, { income: 8 }]);
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [w.databaseId, w.gus]);
    // The guest's own copy, which sharing writes with it.
    await pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key, kind) VALUES ($1 || ':' || $2, $1, $2, $3, 'view', 'Customers', 'a', 'database')", [w.gus, w.databaseId, w.ws]);
    const guest = await w.caller(w.gus);
    const ask = () => summarizeRows(deps, guest, { databaseId: w.databaseId, property: "Income" });
    expect((await ask()).all).toMatchObject({ rows: 2, sum: 15 });
    await pool.query("DELETE FROM app.guest_page WHERE page_id = $1", [w.databaseId]);
    await pool.query("DELETE FROM app.page_share WHERE page_id = $1", [w.databaseId]);
    await refused(ask(), "not_found", /can't be reached/);
  });

  it("gives up on figures that take too long, says so, and works again afterwards", async () => {
    const w = await world({ income: INCOME }, [{ income: 7 }]);
    const ask = () => summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income" });
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE app.row_values IN ACCESS EXCLUSIVE MODE");
      await refused(ask(), "unavailable", /took too long/);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect((await ask()).all.sum).toBe(7);
  }, 20_000);

  it("ends a list of pages with long titles early, and goes on without losing one", async () => {
    const w = await world({}, []);
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ($1 || '_top', $1, 'Top', 'b')", [w.ws]);
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, parent_id) SELECT $1 || '_k' || i, $1, repeat('t', 900), lpad(i::text, 4, '0'), $1 || '_top' FROM generate_series(1, 130) i", [w.ws]);
    const first = await listPages(deps, w.me, { parentId: `${w.ws}_top` });
    expect(first.pages.length).toBeLessThan(MAX_LIST);
    expect(JSON.stringify(first.pages).length).toBeLessThanOrEqual(MAX_LIST_CHARS + 2);
    const seen = first.pages.map((p) => p.id);
    for (let next = first.next; next !== null; ) {
      const list = await listPages(deps, w.me, { parentId: `${w.ws}_top`, cursor: next });
      seen.push(...list.pages.map((p) => p.id));
      next = list.next;
    }
    expect(seen).toEqual(Array.from({ length: 130 }, (_, i) => `${w.ws}_k${i + 1}`));
  });

  it("ends a list of long rows early, between rows, and goes on from there without losing one", async () => {
    const w = await world({ t: prop("Notes", "text") }, Array.from({ length: 12 }, (_, i) => ({ t: String(i).padEnd(i === 5 ? MAX_LIST_CHARS + 10 : 9_000, ".") })));
    const seen: string[] = [];
    let cursor: string | null = null;
    let lists = 0;
    do {
      const list: Awaited<ReturnType<typeof getRows>> = await getRows(deps, w.me, { databaseId: w.databaseId, cursor });
      if (list.rows.length > 1) expect(JSON.stringify(list.rows).length).toBeLessThanOrEqual(MAX_LIST_CHARS + 2);
      expect(list.total).toBe(12);
      seen.push(...list.rows.map((r) => r.id));
      cursor = list.next;
    } while (cursor !== null && ++lists < 20);
    expect(seen).toEqual(w.ids);
    expect(lists).toBe(3);
  });

  it("adds up 20,000 rows, by group, in good time", async () => {
    const w = await world({ x: INCOME, status: STATUS }, Array.from({ length: 20_000 }, (_, i) => ({ x: i, status: i % 2 ? "o_a" : "o_b" })));
    const t = performance.now();
    const found = await summarizeRows(deps, w.me, { databaseId: w.databaseId, property: "Income", groupBy: "Status" });
    expect(performance.now() - t).toBeLessThan(5_000);
    expect([found.all.sum, found.groups!.map((g) => g.rows)]).toEqual([199_990_000, [10_000, 10_000]]);
  });
});

import { testDatabase, type TestDatabase } from "@workspace/db/testing";
import type { Property } from "@workspace/schema";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DELETED_OPTION, MAX_WHERE, OPERATORS, WHERE_EXAMPLE } from "./cells.ts";
import { CHAT_TOOLS } from "./specs.ts";
import { callerOf, getRows, previewRow, summarizeRows, ToolError, type Caller, type ToolDeps } from "./tools.ts";

/**
 * Rows read, found and written in the words a person uses (decision 0181): given ids, a model told someone of nine
 * rows of theirs where there were five.
 */
let db: TestDatabase;
let pool: pg.Pool;
let deps: ToolDeps;
let me: Caller;
let guest: Caller;
beforeAll(async () => {
  db = await testDatabase();
  pool = db.pool;
  deps = { pool, bodies: undefined };
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w', 'W'), ('w2', 'Other')");
  for (const [id, name] of [["u_dana", "Dana Cole"], ["u_omar", "Omar Haddad"], ["u_omar2", "Omar Reed"], ["u_zed", "Zed Away"], ["u_other", "Olga Elsewhere"], ["u_guest", "Gus"], ["u_guest2", "Hidden Guest"], ["u_new", ""]]) {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', true)`, [id, name]);
    // Their names are copied from here, and one who never gave a name has none.
    if (name !== "") await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET name = $2", [id, name]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, $3, $4)", [id === "u_other" ? "w2" : "w", id, id!.startsWith("u_guest") ? "guest" : "member", id === "u_zed" ? new Date() : null]);
  }
  const as = (userId: string) => callerOf(pool, { userId, workspaceId: "w", level: "write", agent: { via: "chat", key: "c" }, privateAllowed: true });
  me = await as("u_dana");
  guest = await as("u_guest");
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const prop = (name: string, type: string, extra: object = {}) => ({ name, type, version: 0, deletedAt: null, ...extra }) as unknown as Omit<Property, "id">;
const options = (...names: string[]) => ({ options: names.map((name, i) => ({ id: `o_${i}`, name, color: "gray" })) });
const TASKS = {
  owner: prop("Owner", "select", options("Dana", "Omar", "Priya")),
  status: prop("Status", "select", options("To do", "In progress", "Done")),
  tags: prop("Tags", "multiSelect", options("Home", "Work", "Home office")),
  due: prop("Due", "date"),
  hours: prop("Hours", "number", { format: "plain" }),
  urgent: prop("Urgent", "checkbox"),
  who: prop("Who", "person"),
  note: prop("Note", "text"),
  link: prop("Link", "url"),
};
type Row = [title: string, cells: Record<string, unknown> | null];
let n = 0;
/** A database; its properties' ids are their keys and a number of its own. */
async function table(properties: Record<string, Omit<Property, "id">>, rows: Row[]) {
  const at = ++n;
  const databaseId = `db_${at}`;
  const id = (key: string) => `${key}_${at}`;
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, scope) VALUES ($1, 'w', 'Tasks', 'a', 'database', 'workspace')", [databaseId]);
  let position = 0;
  for (const [key, property] of Object.entries(properties)) {
    await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, 'w', 'workspace', $3, $4)", [id(key), databaseId, `a${String(position++).padStart(3, "0")}`, JSON.stringify({ ...property, id: id(key) })]);
  }
  for (const [i, [title, cells]] of rows.entries()) {
    const rowId = `r_${at}_${String(i).padStart(4, "0")}`;
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, parent_id, scope) VALUES ($1, 'w', $2, $1, 'row', $3, 'workspace')", [rowId, title, databaseId]);
    if (cells !== null) await pool.query("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ($1, $2, 'w', 'workspace', $3)", [rowId, databaseId, JSON.stringify(Object.fromEntries(Object.entries(cells).map(([k, v]) => [id(k), v])))]);
  }
  return {
    databaseId,
    id,
    row: (i: number) => `r_${at}_${String(i).padStart(4, "0")}`,
    read: async () => (await getRows(deps, me, { databaseId }, true)).rows.map((r) => r.cells),
    /** The titles of the rows a condition finds, by both tools: they must agree on how many. */
    find: async (...where: unknown[]) => {
      const found = await getRows(deps, me, { databaseId, where });
      expect((await summarizeRows(deps, me, { databaseId, where })).all.rows).toBe(found.total);
      expect(found.total).toBe(found.rows.length);
      return found.rows.map((r) => r.title).join(" ");
    },
    /** What would be written. */
    writes: async (cells: Record<string, unknown>, rowId?: string) => Object.fromEntries((await previewRow(deps, me, rowId === undefined ? { databaseId, title: "New", cells } : { rowId, cells })).cells.map((c) => [c.name, c.value])),
  };
}
const is = (property: string, value: unknown, operator = "=") => ({ property, operator, value });
const refused = async (promise: Promise<unknown>, message: RegExp | string) => {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(ToolError);
  expect([(error as ToolError).code, (error as ToolError).message]).toEqual(["invalid", expect.stringMatching(message)]);
};
const TWO: Row[] = [
  ["A", { owner: "o_0", status: "o_2", tags: ["o_0", "o_1"], due: "2026-12-20", hours: 3, urgent: true, who: "u_omar", note: "Call the Printer", link: "https://a.example/x" }],
  ["B", { owner: "o_1", status: "o_0", tags: ["o_2"], due: "2026-12-28", hours: 10, urgent: false, who: "u_dana", note: "100%_done", link: "https://b.example" }],
  ["C", { owner: "o_0", status: "o_0", tags: [], due: "2027-01-04T10:00:00Z", hours: -2.5, note: "" }],
  ["D", {}],
  ["E", null],
];

describe("positive", () => {
  it("reads cells by their property's name, with options and people by theirs", async () => {
    const t = await table(TASKS, TWO);
    expect(await t.read()).toEqual([
      { Owner: "Dana", Status: "Done", Tags: ["Home", "Work"], Due: "2026-12-20", Hours: 3, Urgent: true, Who: "Omar Haddad", Note: "Call the Printer", Link: "https://a.example/x" },
      { Owner: "Omar", Status: "To do", Tags: ["Home office"], Due: "2026-12-28", Hours: 10, Urgent: false, Who: "Dana Cole", Note: "100%_done", Link: "https://b.example" },
      { Owner: "Dana", Status: "To do", Due: "2027-01-04T10:00:00Z", Hours: -2.5 },
      {},
      {},
    ]);
    // Without asking for names, as connected apps read them.
    expect((await getRows(deps, me, { databaseId: t.databaseId })).rows[0]!.cells).toMatchObject({ [t.id("owner")]: "o_0" });
  });

  it.each<[string, unknown[], string]>([
    ["a select", [is("Owner", "Dana")], "A C"],
    ["a select, not", [is("Owner", "Dana", "!=")], "B D E"],
    ["a select, by part of its options' names", [is("Status", "o", "contains")], "A B C"],
    ["a multi-select that has it", [is("Tags", "Home")], "A"],
    ["a multi-select that hasn't", [is("Tags", "Home", "!=")], "B C D E"],
    ["a multi-select, by part of a name", [is("Tags", "home", "contains")], "A B"],
    ["a day", [is("Due", "2027-01-04")], "C"],
    ["another day", [is("Due", "2027-01-04", "!=")], "A B D E"],
    ["before a day", [is("Due", "2026-12-28", "<")], "A"],
    ["by a day", [is("Due", "2026-12-28", "<=")], "A B"],
    ["after a day", [is("Due", "2026-12-28", ">")], "C"],
    ["from a day", [is("Due", "2026-12-28", ">=")], "B C"],
    ["a number", [is("Hours", 10)], "B"],
    ["another number", [is("Hours", 10, "!=")], "A C D E"],
    ["less, as numbers and not as text", [is("Hours", "10", "<")], "A C"],
    ["at most", [is("Hours", 3, "<=")], "A C"],
    ["more", [is("Hours", 3, ">")], "B"],
    ["at least", [is("Hours", 3, ">=")], "A B"],
    ["ticked", [is("Urgent", true)], "A"],
    ["not ticked, never touched too", [is("Urgent", "no")], "B C D E"],
    ["not ticked, said the other way", [is("Urgent", true, "!=")], "B C D E"],
    ["a person", [is("Who", "Omar Haddad")], "A"],
    ["not a person", [is("Who", "Dana Cole", "!=")], "A C D E"],
    ["text", [is("Note", "call the printer")], "A"],
    ["other text", [is("Note", "call the printer", "!=")], "B C D E"],
    ["part of a text", [is("Note", "PRINT", "contains")], "A"],
    ["part of a link", [is("Link", "b.example", "contains")], "B"],
    ["the row's title", [is("title", "b")], "B"],
    ["empty text", [{ property: "Note", operator: "empty" }], "C D E"],
    ["text", [{ property: "Note", operator: "not empty" }], "A B"],
    ["no options", [{ property: "Tags", operator: "empty" }], "C D E"],
    ["all of several", [is("Owner", "Dana"), is("Status", "Done", "!="), is("Due", "2027-01-01", ">")], "C"],
  ])("finds rows by %s", async (_what, where, titles) => {
    expect(await (await table(TASKS, TWO)).find(...where)).toBe(titles);
  });

  it("works out figures of the rows that fit, whole and by group, and says that is what they are", async () => {
    const t = await table(TASKS, TWO);
    const found = await summarizeRows(deps, me, { databaseId: t.databaseId, property: "Hours", groupBy: "Status", where: [is("Owner", "Dana")] });
    expect(found).toMatchObject({ all: { rows: 2, filled: 2, sum: 0.5 }, covers: expect.stringContaining("matches `where`") });
    expect(found.groups).toMatchObject([{ value: "To do", rows: 1, sum: -2.5 }, { value: "Done", rows: 1, sum: 3 }]);
    expect((await summarizeRows(deps, me, { databaseId: t.databaseId })).covers).toContain("Every row of the database");
  });

  it("takes a new row's cells by name, and gives them as they are stored", async () => {
    const t = await table(TASKS, TWO);
    const cells = { Owner: "Omar", status: "in progress", Tags: "Home, Work", Due: " 2027-02-01 ", Hours: "2.5", Urgent: "yes", Who: "Dana", Note: "Hi", Link: "https://c.example" };
    expect(await t.writes(cells)).toEqual({ Owner: "o_1", Status: "o_1", Tags: ["o_0", "o_1"], Due: "2027-02-01", Hours: 2.5, Urgent: true, Who: "u_dana", Note: "Hi", Link: "https://c.example" });
  });

  it("takes them by id too, and a change to a row the same way", async () => {
    const t = await table(TASKS, TWO);
    expect(await t.writes({ [t.id("status")]: "o_2", [t.id("who")]: "u_omar2" }, t.row(1))).toEqual({ Status: "o_2", Who: "u_omar2" });
    expect(await t.writes({ Status: "Done", Tags: ["Work", "o_0"] }, t.row(1))).toEqual({ Status: "o_2", Tags: ["o_1", "o_0"] });
    expect(await t.writes({ Due: null, Note: null }, t.row(1))).toEqual({ Due: null, Note: null });
  });
});

describe("negative", () => {
  it.each<[string, unknown, RegExp]>([
    ["no list", "Owner = Dana", /is a list of at most/],
    ["too many", Array.from({ length: MAX_WHERE + 1 }, () => is("Owner", "Dana")), /at most 10/],
    ["no condition", [null], /an operator \(one of =, !=/],
    ["no test", [{ property: "Owner", value: "Dana" }], /an operator \(one of/],
    ["a made-up test", [is("Owner", "Dana", "LIKE")], /an operator \(one of/],
    ["no property", [{ operator: "=", value: "Dana" }], /name the property/],
    ["a property that isn't there", [is("Assignee", "Dana")], /no property called that/],
    ["an option that isn't there", [is("Owner", "Lena")], /^Owner has no option called "Lena". Its options are "Dana", "Omar", "Priya"$/],
    ["a select, before", [is("Owner", "Dana", "<")], /can be compared with =, !=, contains/],
    ["text, before", [is("Note", "x", "<")], /can be compared with/],
    ["a number, contains", [is("Hours", 1, "contains")], /can be compared with/],
    ["a day, contains", [is("Due", "2026", "contains")], /can be compared with/],
    ["a box, before", [is("Urgent", true, "<")], /can be compared with =, !=,/],
    ["a person, before", [is("Who", "Dana Cole", "<")], /can be compared with/],
    ["a written-out number", [is("Hours", "1,000")], /a plain number/],
    ["no number", [is("Hours", "Infinity")], /a plain number/],
    ["words for a day", [is("Due", "tomorrow")], /as YYYY-MM-DD/],
    ["a day that isn't one", [is("Due", "2026-02-30")], /as YYYY-MM-DD/],
    ["a box and a word", [is("Urgent", "maybe")], /true or false/],
    ["nothing to compare with", [is("Owner", " ")], /say what to compare with/],
    ["a list of values", [is("Owner", ["Dana", "Omar"])], /compare with one value. For either of two, ask twice/],
    ["an object", [is("title", { a: 1 })], /compare with one value/],
    ["the title column's heading", [is("Task", "A")], /For the row's title, name `title`$/],
    ["nothing but a NUL", [is("Note", "\0")], /say what to compare with/],
    ["a very long text", [is("Note", "x".repeat(1_001))], /at most 1000 characters/],
    ["a first name two have", [is("Who", "Omar")], /more than one person/],
    ["someone who left", [is("Who", "Zed Away")], /nobody in this workspace/],
    ["someone of another workspace", [is("Who", "u_other")], /nobody in this workspace/],
  ])("refuses a condition with %s, in both tools", async (_what, where, message) => {
    const t = await table(TASKS, TWO);
    await refused(getRows(deps, me, { databaseId: t.databaseId, where }), message);
    await refused(summarizeRows(deps, me, { databaseId: t.databaseId, where }), message);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ["an option that isn't there", { Status: "Finished" }, /^Status has no option called "Finished". Its options are "To do", "In progress", "Done"$/],
    ["one such among several", { Tags: ["Home", "Garden"] }, /Tags has no option called "Garden"/],
    ["a property that isn't there", { Colour: "red" }, /no property called that/],
    ["the same property twice", { Status: "Done", status: "To do" }, /Status is given twice/],
    ["words for a number", { Hours: "two" }, /Hours: a finite number expected/],
    ["words for a day", { Due: "next week" }, /Due: a date expected/],
    ["no person", { Who: "Nobody" }, /nobody in this workspace/],
    ["a number for a person", { Who: 7 }, /a person in this workspace expected/],
    ["a number for an option", { Status: 2 }, /Status has no option called "2". Its options are/],
    ["a list for an option", { Status: ["Done"] }, /one of its options expected/],
    ["a yes for options", { Tags: true }, /one or more of its options/],
    ["a list with something else in it", { Tags: [{}] }, /one or more of its options/],
    ["neither yes nor no", { Urgent: "maybe" }, /true or false expected/],
  ])("refuses to write %s", async (_what, cells, message) => {
    const t = await table(TASKS, TWO);
    await refused(t.writes(cells), message);
    await refused(t.writes(cells, t.row(0)), message);
  });

  it("doesn't take a blank for clearing a value, and says how to", async () => {
    const t = await table(TASKS, TWO);
    for (const cells of [{ Due: "" }, { Status: "" }, { Hours: " " }, { Note: "" }, { Note: "  " }, { Tags: [] }]) await refused(t.writes({ Urgent: true, ...cells }, t.row(0)), /is blank here. Leave it out to keep what is there; give null only if/);
  });

  it("neither finds rows by what the app works out, nor writes it", async () => {
    const t = await table({ total: prop("Total", "formula"), name: prop("Name", "text") }, [["A", {}]]);
    await refused(t.find(is("Total", 1)), /worked out on people's devices/);
    await refused(t.writes({ Total: 1 }), /worked out by the app/);
  });

  it("finds no row, and says so, where the person may not read", async () => {
    const t = await table(TASKS, TWO);
    for (const read of [getRows, summarizeRows]) await expect(read(deps, guest, { databaseId: t.databaseId, where: [is("Owner", "Dana")] })).rejects.toMatchObject({ code: "not_found" });
  });

  it("doesn't tell a guest of other guests", async () => {
    const t = await table(TASKS, [["A", { who: "u_guest2" }], ["B", { who: "u_guest" }], ["C", { who: "u_dana" }]]);
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, 'u_guest', 'view')", [t.databaseId]);
    await pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key, kind) VALUES ('u_guest:' || $1, 'u_guest', $1, 'w', 'view', 'Tasks', 'a', 'database')", [t.databaseId]);
    const read = (where?: unknown) => getRows(deps, guest, { databaseId: t.databaseId, ...(where === undefined ? {} : { where }) }, true);
    expect((await read()).rows.map((r) => r.cells)).toEqual([{ Who: "Someone" }, { Who: "Gus" }, { Who: "Dana Cole" }]);
    for (const name of ["Hidden Guest", "u_guest2", "Not A Person"]) await refused(read([is("Who", name)]), /^Who: nobody in this workspace has that name$/);
    expect((await read([is("Who", "Gus")])).rows.map((r) => r.title)).toEqual(["B"]);
    // A member is told.
    expect(await t.find(is("Who", "Hidden Guest"))).toBe("A");
  });

  it("takes what is compared with as words, never as SQL", async () => {
    const t = await table(TASKS, TWO);
    for (const value of ["' OR true --", "%", "_", "\\", "$1"]) expect(await t.find(is("Note", value))).toBe("");
    expect(await t.find(is("Note", "%_d", "contains"))).toBe("B");
    expect(await t.find(is("Note", "call\0 the printer"))).toBe("A");
  });
});

describe("edge cases", () => {
  it("names properties of one name by their ids, and leaves out deleted ones", async () => {
    const t = await table({ a: prop("Cost", "number"), b: prop("cost ", "number"), c: prop("", "text"), d: { ...prop("Old", "text"), deletedAt: "2026-01-01T00:00:00Z" } }, [["A", { a: 1, b: 2, c: "x", d: "gone" }]]);
    expect(await t.read()).toEqual([{ [t.id("a")]: 1, [t.id("b")]: 2, [t.id("c")]: "x" }]);
    await refused(t.find(is("Cost", 1)), /more than one property/);
    expect(await t.find(is(t.id("b"), 2))).toBe("A");
    await refused(t.find(is("Old", "gone")), /no property called that/);
  });

  it("says so of a deleted option, and calls someone who left Someone", async () => {
    const t = await table(TASKS, [["A", { status: "o_9", tags: ["o_0", "o_9"], who: "u_zed" }], ["B", { who: "u_new" }]]);
    expect(await t.read()).toEqual([{ Status: DELETED_OPTION, Tags: ["Home", DELETED_OPTION], Who: "Someone" }, { Who: "Someone" }]);
    expect(await t.find(is("Status", "Done", "!="))).toBe("A B");
    expect(await t.find(is("Who", "u_new"))).toBe("B");
  });

  it("tells options apart by letter case where both are there, and lists only the first of many", async () => {
    const t = await table({ s: prop("Size", "select", options("m", "M")), many: prop("Many", "select", options(...Array.from({ length: 60 }, (_, i) => `n${i}`))), none: prop("None", "select", options()) }, [["small", { s: "o_0" }], ["big", { s: "o_1" }]]);
    expect([await t.find(is("Size", "m")), await t.find(is("Size", "M"))]).toEqual(["small", "big"]);
    await refused(t.writes({ Many: "x" }), /"n49" and others$/);
    await refused(t.writes({ None: "x" }), /It has no options$/);
  });

  it("takes an option whose name has a comma whole", async () => {
    const t = await table({ tags: prop("Tags", "multiSelect", options("Sales, EMEA", "Work")) }, []);
    expect(await t.writes({ Tags: "Sales, EMEA" })).toEqual({ Tags: ["o_0"] });
    expect(await t.writes({ Tags: "Work, work" })).toEqual({ Tags: ["o_1"] });
  });

  it("leaves a new row's blanks out", async () => {
    const t = await table(TASKS, []);
    expect(await t.writes({ Owner: "", Status: null, Tags: [], Note: "  ", Hours: 0, Urgent: false })).toEqual({ Hours: 0, Urgent: false });
  });

  it("reads a number as text where the column is text, and compares accents written either way", async () => {
    const t = await table({ note: prop("Note", "text") }, [["A", { note: "Cafe\u0301 " }]]);
    expect(await t.writes({ Note: 12 })).toEqual({ Note: "12" });
    expect(await t.find(is("Note", "CAFÉ"))).toBe("A");
  });

  it("goes by a property called Title before the row's title", async () => {
    const t = await table({ title: prop("Title", "text") }, [["A", { title: "Dr" }], ["Dr", {}]]);
    expect(await t.find(is("title", "dr"))).toBe("A");
    expect(await (await table({}, [["", null], [" ", null], ["X", null]])).find({ property: "title", operator: "not empty" })).toBe("X");
  });

  it("reads on through more rows that fit than one list holds, counting only those", async () => {
    const t = await table({ s: prop("Side", "select", options("L", "R")) }, Array.from({ length: 230 }, (_, i): Row => [String(i), { s: i % 2 === 0 ? "o_0" : "o_1" }]));
    const where = [is("Side", "L")];
    const first = await getRows(deps, me, { databaseId: t.databaseId, where }, true);
    expect([first.total, first.rows.length]).toEqual([115, 100]);
    expect(first.note).toMatch(/Only the rows that match .* These are only some/);
    const second = await getRows(deps, me, { databaseId: t.databaseId, where, cursor: first.next }, true);
    expect([second.total, second.rows.length, second.next]).toEqual([115, 15, null]);
    expect([...first.rows, ...second.rows].every((r) => r.cells["Side"] === "L" && Number(r.title) % 2 === 0)).toBe(true);
    expect(new Set([...first.rows, ...second.rows].map((r) => r.id)).size).toBe(115);
  });

  it("refuses to go on with a list by other conditions than it began with", async () => {
    const t = await table({ s: prop("Side", "select", options("L", "R")) }, Array.from({ length: 230 }, (_, i): Row => [String(i), { s: i % 2 === 0 ? "o_0" : "o_1" }]));
    const page = (where?: unknown, cursor?: unknown) => getRows(deps, me, { databaseId: t.databaseId, where, cursor });
    const [some, all] = [(await page([is("Side", "L")])).next, (await page()).next];
    for (const [where, cursor] of [[undefined, some], [[], some], [[is("Side", "R")], some], [[is("Side", "L")], all]]) await refused(page(where, cursor), /with the same `where`/);
    expect((await page([], all)).rows).toHaveLength(100);
  });

  it("finds the rows of every option of one name, and won't guess which to write", async () => {
    const same = [["a", "Done"], ["b", "Done"], ["c", "done"], ["d", "2026"]].map(([id, name]) => ({ id: `o_${id}`, name, color: "gray" }));
    const t = await table({ s: prop("Status", "select", { options: same }), m: prop("Many", "multiSelect", { options: same }) }, [["A", { s: "o_a", m: ["o_b"] }], ["B", { s: "o_b" }], ["C", { s: "o_c" }], ["D", { s: "o_d" }]]);
    expect([await t.find(is("Status", "Done")), await t.find(is("Status", "Done", "!=")), await t.find(is("Status", "DONE")), await t.find(is("Many", "Done"))]).toEqual(["A B", "C D", "A B C", "A"]);
    await refused(t.writes({ Status: "Done" }), /more than one option called "Done": give the id/);
    expect(await t.writes({ Status: "o_b", Many: ["done", 2026] })).toEqual({ Status: "o_b", Many: ["o_c", "o_d"] });
    expect(await t.writes({ Status: 2026 })).toEqual({ Status: "o_d" });
  });

  it("tells two people of one name apart by their ids, as it writes them", async () => {
    for (const id of ["u_sam1", "u_sam2"]) {
      await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'Sam Lee', $1 || '@example.test', true)`, [id]);
      await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, 'Sam Lee') ON CONFLICT (user_id) DO UPDATE SET name = 'Sam Lee'", [id]);
      await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w', $1, 'member')", [id]);
    }
    const t = await table(TASKS, [["A", { who: "u_sam1" }], ["B", { who: "u_sam2" }]]);
    expect(await t.read()).toEqual([{ Who: "Sam Lee (u_sam1)" }, { Who: "Sam Lee (u_sam2)" }]);
    await refused(t.find(is("Who", "Sam Lee")), /"Sam Lee \(u_sam1\)", "Sam Lee \(u_sam2\)"|"Sam Lee \(u_sam2\)", "Sam Lee \(u_sam1\)"/);
    expect(await t.find(is("Who", "Sam Lee (u_sam2)"))).toBe("B");
    expect(await t.writes({ Who: "Sam Lee (u_sam1)" })).toEqual({ Who: "u_sam1" });
  });

  it("reads a property named as another's id by its own id", async () => {
    const t = await table({ a: prop(`b_${n + 1}`, "text"), b: prop("Other", "text") }, [["A", { a: "x", b: "y" }]]);
    expect(await t.read()).toEqual([{ [t.id("a")]: "x", Other: "y" }]);
  });

  it("tells a model all it needs of a condition in the words of the field, as some see no more", () => {
    for (const name of ["get_rows", "summarize_rows"]) {
      const said = (CHAT_TOOLS.find((t) => t.name === name)!.schema as { properties: { where: { description: string } } }).properties.where.description;
      for (const operator of OPERATORS) expect(said).toContain(operator);
      expect(said).toContain(WHERE_EXAMPLE);
    }
    expect((JSON.parse(WHERE_EXAMPLE) as Array<{ operator: string }>).every((c) => (OPERATORS as readonly string[]).includes(c.operator))).toBe(true);
  });

  it("says that nothing fits, and takes an empty list of conditions for none", async () => {
    const t = await table(TASKS, TWO);
    expect(await getRows(deps, me, { databaseId: t.databaseId, where: [is("Owner", "Priya")] })).toMatchObject({ total: 0, rows: [], note: "No row matches `where`." });
    expect((await getRows(deps, me, { databaseId: t.databaseId, where: [] })).total).toBe(5);
  });
});

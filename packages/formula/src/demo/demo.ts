import {
  cellKey,
  cellValue,
  createZoneContext,
  displayValue,
  evaluate,
  groupRows,
  prepareFilter,
  sortRows,
  toStored,
  type Cell,
  type EvaluateInput,
  type EvaluationResult,
  type RowSource,
  type SchemaSnapshot,
  type StoredValue,
  type Value,
  type ZoneData,
} from "../index.ts";

/**
 * The M3a demo (evaluator plan, PR 10): a small project tracker run through the public API only. It is pure, so the
 * same call always returns the same lines; `bin.ts` prints them and a test compares them with a golden file.
 */

type Property = SchemaSnapshot["databases"][number]["properties"][number];
type Definition = EvaluateInput["definitions"] extends ReadonlyMap<string, infer D> ? D : never;
type Rows = Record<string, Record<string, StoredValue>>;

const id = (name: string) => `p_${name.replaceAll(" ", "_").padEnd(22, "_")}`;
const base = { version: 0, deletedAt: null };
const text = (name: string): Property => ({ ...base, id: id(name), name, type: "text" });
const formula = (name: string): Property => ({ ...base, id: id(name), name, type: "formula" });

const CLOCK = Date.UTC(2026, 10, 25, 9, 0);
/** A fixture zone, one hour ahead of UTC until a transition puts it two ahead. */
const ZONE: ZoneData = { name: "Fixture/Central", tzdataVersion: "fixture-1", initialOffsetSec: 3600, transitions: [{ atUtcMs: Date.UTC(2027, 2, 28, 1), offsetSec: 7200 }] };

const STATUS = [
  { id: "todo", name: "To do" },
  { id: "doing", name: "Doing" },
  { id: "done", name: "Done" },
];

const people: Property[] = [text("Name")];
const projects: Property[] = [
  text("Project"),
  { ...base, id: id("Tasks"), name: "Tasks", type: "relation", targetDatabaseId: "tasks" },
  { ...base, id: id("Hours left"), name: "Hours left", type: "rollup", relationPropertyId: id("Tasks"), targetPropertyId: id("Remaining"), aggregate: "sum" },
];
const tasks: Property[] = [
  text("Title"),
  { ...base, id: id("Status"), name: "Status", type: "select", options: STATUS },
  { ...base, id: id("Estimate"), name: "Estimate", type: "number", format: "plain" },
  { ...base, id: id("Done"), name: "Done", type: "checkbox" },
  { ...base, id: id("Due"), name: "Due", type: "date" },
  { ...base, id: id("Owner"), name: "Owner", type: "relation", targetDatabaseId: "people" },
  formula("Remaining"),
  formula("Days left"),
  formula("Due hour"),
  formula("Pace"),
  formula("Safe pace"),
  formula("Urgency"),
  formula("Label"),
];
/** One row whose formulas each end in a state rather than a value. */
const lab: Property[] = [text("Case"), formula("Cycle A"), formula("Cycle B"), formula("Disabled"), formula("Not synced"), formula("Newer"), formula("Too costly"), formula("Broken")];

const SCHEMA: SchemaSnapshot = {
  databases: [
    { id: "people", titlePropertyId: id("Name"), properties: people },
    { id: "projects", titlePropertyId: id("Project"), properties: projects },
    { id: "tasks", titlePropertyId: id("Title"), properties: tasks },
    { id: "lab", titlePropertyId: id("Case"), properties: lab },
  ],
};

/** Formulas as a person types them, with property names. */
const WRITTEN: Record<string, [database: Property[], text: string]> = {
  Remaining: [tasks, "IF([Done], 0, [Estimate])"],
  "Days left": [tasks, "DAYS(DB.DATEONLY([Due]), TODAY())"],
  "Due hour": [tasks, "HOUR([Due])"],
  Pace: [tasks, "[Remaining] / [Days left]"],
  "Safe pace": [tasks, 'IFERROR([Pace], "due today")'],
  Urgency: [tasks, 'IF([Done], "Done", IF([Days left] <= 2, "Due soon", "Later"))'],
  Label: [tasks, 'UPPER(LEFT([Title], 1)) & ": " & [Owner]'],
  "Cycle A": [lab, "[Cycle B] + 1"],
  "Cycle B": [lab, "[Cycle A] + 1"],
  Disabled: [lab, "1 + 1"],
  Newer: [lab, "2 + 2"],
  // Each term builds and joins a text at the length cap; together they cost more than one cell may spend.
  "Too costly": [lab, Array.from({ length: 30 }, () => 'LEN(REPT("x", 32767) & "")').join(" + ")],
};

function store(database: Property[], written: string): string {
  const result = toStored([{ t: "text", text: written }], database.map((p) => ({ id: p.id, name: p.name, state: "live" as const })), "");
  if (!result.ok) throw new Error(`the demo formula ${written} doesn't save: ${result.errors[0]!.code}`);
  return result.source;
}

function definitions(unsynced: readonly string[] = []): Map<string, Definition> {
  const map = new Map<string, Definition>();
  const define = (name: string, source: string, extra: Partial<Definition> = {}) =>
    map.set(id(name), { propertyId: id(name), databaseId: "", languageVersion: 1, source, rev: 0, disabled: false, updatedBy: null, updatedAt: "2026-11-25T09:00:00Z", ...extra });
  for (const [name, [database, written]] of Object.entries(WRITTEN)) define(name, store(database, written));
  map.get(id("Disabled"))!.disabled = true;
  map.get(id("Newer"))!.languageVersion = 2;
  // Source that validation should have refused, as if a bad record had synced: it reads as #NAME?, not a crash.
  define("Broken", "[#p_Case__________________] +");
  // "Not synced" has no definition yet, so its cells are calculating; a demo step leaves others out the same way.
  for (const name of unsynced) map.delete(id(name));
  return map;
}

const ROWS: Rows = {
  ana: { [id("Name")]: "Ana" },
  bo: { [id("Name")]: "Börje" },
  web: { [id("Project")]: "Website" },
  t1: { [id("Title")]: "write copy", [id("Status")]: "doing", [id("Estimate")]: 6, [id("Done")]: false, [id("Due")]: "2026-11-27T16:30:00Z" },
  t2: { [id("Title")]: "pick photos", [id("Status")]: "todo", [id("Estimate")]: 3, [id("Done")]: false, [id("Due")]: "2026-11-25" },
  t3: { [id("Title")]: "launch", [id("Status")]: "todo", [id("Estimate")]: 8, [id("Done")]: false, [id("Due")]: "2026-12-04T08:00:00Z" },
  t4: { [id("Title")]: "set up domain", [id("Status")]: "done", [id("Estimate")]: 2, [id("Done")]: true, [id("Due")]: "2026-11-20" },
  lab1: { [id("Case")]: "states" },
};
const ROW_IDS: Record<string, string[]> = { people: ["ana", "bo"], projects: ["web"], tasks: ["t1", "t2", "t3", "t4"], lab: ["lab1"] };
const EDGES: Record<string, string[]> = {
  [`web ${id("Tasks")}`]: ["t1", "t2", "t3", "t4"],
  [`t1 ${id("Owner")}`]: ["ana"],
  [`t2 ${id("Owner")}`]: ["bo"],
  [`t3 ${id("Owner")}`]: ["ana", "bo"],
};

function source(rows: Rows): RowSource {
  return {
    rowIds: (databaseId) => ROW_IDS[databaseId] ?? [],
    getValue: (rowId, propertyId) => rows[rowId]?.[propertyId] ?? null,
    getEdges: (rowId, relationId) => EDGES[`${rowId} ${relationId}`] ?? [],
  };
}

const zone = createZoneContext(ZONE, CLOCK);
const NAMES = new Map(SCHEMA.databases.flatMap((database) => database.properties.map((p) => [p.id, p.name] as const)));

function run(rows: Rows, extra: Partial<EvaluateInput> = {}, unsynced: readonly string[] = []): EvaluationResult {
  return evaluate({ schema: SCHEMA, definitions: definitions(unsynced), rows: source(rows), readSet: { hash: "demo" }, principal: "member", clock: { nowUtcMs: CLOCK }, zone: ZONE, maxLanguageVersion: 1, ...extra });
}

const show = (value: Value) => {
  if (typeof value === "string") return value === "" ? "(empty)" : JSON.stringify(value);
  if (typeof value === "object" && value.t === "empty") return "(empty)";
  return displayValue(value, zone);
};

function showCell(cell: Cell | undefined): string {
  if (cell === undefined) return "(none)";
  const read = cellValue(cell);
  if (read.kind !== "value") return read.kind;
  const value = read.value;
  return typeof value === "object" && value.t === "error" ? `${value.code}${value.reason === undefined ? "" : ` (${value.reason})`}` : show(value);
}

const get = (result: EvaluationResult, rowId: string, name: string) => result.cells.get(cellKey(rowId, id(name)));

/** Higher wins: the state a view shows as a whole when a column it filters, sorts or groups on has one (section 11). */
const STATE_RANK = { calculating: 1, updateRequired: 2, notAvailable: 3 } as const;

/**
 * The demo's task view: open tasks (Remaining > 0), sorted by Days left, grouped by Urgency. If any cell in those
 * columns has no value, the view shows that state as a whole rather than a partial set of rows.
 */
function taskView(result: EvaluationResult): string[] {
  const columns = ["Remaining", "Days left", "Urgency"];
  const values = new Map<string, Value>();
  let state: keyof typeof STATE_RANK | null = null;
  for (const rowId of ROW_IDS.tasks!) {
    for (const name of columns) {
      const read = cellValue(get(result, rowId, name)!);
      if (read.kind === "value") values.set(`${rowId} ${name}`, read.value);
      else if (state === null || STATE_RANK[read.kind] > STATE_RANK[state]) state = read.kind;
    }
  }
  if (state !== null) return [`  The whole view shows: ${state}.`];
  const valueOf = (rowId: string, name: string) => values.get(`${rowId} ${name}`)!;
  const remaining = tasks.find((p) => p.name === "Remaining")!;
  const open = prepareFilter({ propertyId: remaining.id, operator: "greaterThan", value: 0 }, remaining, zone);
  const kept = ROW_IDS.tasks!.filter((rowId) => open({ kind: "value", value: valueOf(rowId, "Remaining") }).match);
  const sorted = sortRows(
    kept.map((rowId) => ({ rowId, value: valueOf(rowId, "Days left") })),
    false,
    zone,
  );
  // groupRows orders rows within a group by the group key and row id, so the view's own sort is reapplied by rank.
  const rank = new Map(sorted.map((rowId, index) => [rowId, index]));
  const groups = groupRows(
    sorted.map((rowId) => ({ rowId, value: valueOf(rowId, "Urgency") })),
    false,
    zone,
  );
  const lines = [`  Filter Remaining > 0 keeps ${kept.length} of ${ROW_IDS.tasks!.length} tasks.`];
  for (const group of groups) {
    const order = [...group.rowIds].sort((a, b) => rank.get(a)! - rank.get(b)!);
    lines.push(`  ${displayValue(group.label, zone)}: ${order.map((rowId) => `${ROWS[rowId]![id("Title")]} (${showCell(get(result, rowId, "Days left"))} days)`).join(", ")}`);
  }
  return lines;
}

function table(header: string[], rows: string[][]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i]!.length)));
  const line = (cells: string[]) => `  ${cells.map((cell, i) => cell.padEnd(widths[i]!)).join("  ")}`.trimEnd();
  return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)];
}

const sameCells = (a: EvaluationResult, b: EvaluationResult) =>
  a.cells.size === b.cells.size && [...a.cells].every(([key, cell]) => JSON.stringify(cell) === JSON.stringify(b.cells.get(key)));

export function demo(): string[] {
  const lines: string[] = [];
  const say = (...more: string[]) => lines.push(...more);

  say("M3a formula evaluator demo", "", `Clock ${new Date(CLOCK).toISOString()}, zone ${ZONE.name} (UTC+1).`, "");

  say("1. Writing a formula with names", "");
  const written = WRITTEN.Remaining![1];
  say(`  typed:  ${written}`, `  stored: ${store(tasks, written)}`, "  Stored source names properties by id, with the language's own separator, so renaming a property never breaks it.", "");

  say("2. A full pass", "");
  const full = run(ROWS);
  const columns = ["Remaining", "Days left", "Due hour", "Pace", "Safe pace", "Urgency", "Label"];
  say(...table(["Task", ...columns], ROW_IDS.tasks!.map((rowId) => [String(ROWS[rowId]![id("Title")]), ...columns.map((name) => showCell(get(full, rowId, name)))])));
  say("", `  Website's Hours left (a rollup summing Remaining over its tasks): ${showCell(get(full, "web", "Hours left"))}`);
  say(`  "launch" is due ${show({ t: "datetime", ms: Date.UTC(2026, 11, 4, 8) })} local time; Due hour reads ${showCell(get(full, "t3", "Due hour"))} in the zone, not 8 as in UTC.`);
  say(`  "pick photos" is due today, so its Pace is ${showCell(get(full, "t2", "Pace"))}, and Safe pace catches it with IFERROR: ${showCell(get(full, "t2", "Safe pace"))}.`, "");

  say("3. An edit, and an incremental pass", "");
  const edited: Rows = { ...ROWS, t1: { ...ROWS.t1!, [id("Done")]: true, [id("Status")]: "done" } };
  const incremental = run(edited, { previous: full.state, dirty: [{ rowId: "t1", propertyId: id("Done") }, { rowId: "t1", propertyId: id("Status") }] });
  const recomputed = run(edited);
  const changed = [...incremental.cells]
    .filter(([key, cell]) => JSON.stringify(cell) !== JSON.stringify(full.cells.get(key)))
    .map(([key]) => {
      const [rowId, propertyId] = key.split("\u0000") as [string, string];
      return `${rowId} ${NAMES.get(propertyId)}`;
    });
  say(`  "write copy" is marked done. Cells that changed: ${changed.join(", ")}.`);
  say(`  Website's Hours left is now ${showCell(get(incremental, "web", "Hours left"))}.`);
  say(`  The incremental pass equals a full recompute: ${sameCells(incremental, recomputed) ? "yes" : "NO"}.`, "");

  say("4. A view: open tasks, sorted by Days left, grouped by Urgency", "");
  say(...taskView(incremental), "");

  say("5. The same view while a formula it uses hasn't synced", "");
  const waiting = run(edited, {}, ["Remaining"]);
  say(...table(["Task", "Remaining"], ROW_IDS.tasks!.map((rowId) => [String(ROWS[rowId]![id("Title")]), showCell(get(waiting, rowId, "Remaining"))])));
  say("", ...taskView(waiting));
  say("  It filters on Remaining, so it waits rather than showing a partial set of rows. A row-only guest's view:");
  say(...taskView(run(edited, { principal: "rowOnlyGuest" })), "");

  say("6. Cells that end in a state", "");
  const guest = run(ROWS, { principal: "rowOnlyGuest" });
  const states: [string, string][] = [
    ["Cycle A", "reads Cycle B, which reads Cycle A"],
    ["Disabled", "an admin turned it off"],
    ["Not synced", "no definition yet"],
    ["Newer", "written for language version 2"],
    ["Too costly", "runs out of cell fuel"],
    ["Broken", "source that doesn't parse"],
  ];
  say(...table(["Formula", "Why", "Member sees", "Row-only guest sees"], states.map(([name, why]) => [name, why, showCell(get(full, "lab1", name)), showCell(get(guest, "lab1", name))])));
  const fuel = get(full, "lab1", "Too costly");
  say("", `  The costly cell stopped after ${fuel !== undefined && "fuel" in fuel ? fuel.fuel.toLocaleString("en-US") : "?"} units of fuel; every cell may spend 216,609.`);
  say("  A row-only guest gets notAvailable for every formula without any evaluation.");
  return lines;
}

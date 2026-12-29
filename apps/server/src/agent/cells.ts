import type { Property } from "@workspace/schema";
import { cellProblem } from "@workspace/schema/cells";
import type pg from "pg";
import { propertyNamed, ToolError, type Caller } from "./tools.ts";

/**
 * A row's cells in the words a person reads, and rows found by them (decision 0181). A cell holds the id of an option or
 * of a person. A small model given those ids matched them to names by eye, and told someone of nine rows of theirs
 * where there were five, one of them right.
 */
export type Named = { readonly id: string; readonly property: Property };

/** What an option that is no longer there is called. */
export const DELETED_OPTION = "(an option that was deleted)";
/** The most names one refusal lists. */
const MAX_NAMED = 50;
const COMPUTED: ReadonlySet<string> = new Set(["formula", "rollup", "relation"]);

const plain = (words: string) => words.normalize("NFC").trim().toLowerCase();
const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);

/** Someone who never gave a name has "". */
type Member = { user_id: string; name: string };
/** The people this person may know of by name, as their devices are given them: a guest isn't told of other guests. */
const membersOf = async (pool: pg.Pool, caller: Caller): Promise<Member[]> =>
  (await pool.query<Member>("SELECT user_id, COALESCE(name, '') AS name FROM app.workspace_member WHERE workspace_id = $1 AND removed_at IS NULL AND ($2 OR role <> 'guest' OR user_id = $3)", [caller.workspaceId, caller.role !== "guest", caller.userId])).rows;

/** How someone is written whose name another has too. */
const withId = (m: Member) => `${m.name.trim()} (${m.user_id})`;

/** The person of an id or a name: the whole name, or else a part of it that only one person has. */
function personOf(members: readonly Member[], property: Property, said: string): string {
  const wanted = plain(said);
  const byId = members.find((m) => m.user_id === said.trim() || (m.name !== "" && withId(m) === said.trim()));
  if (byId !== undefined) return byId.user_id;
  const whole = members.filter((m) => plain(m.name) === wanted);
  const found = whole.length > 0 ? whole : members.filter((m) => plain(m.name).split(/\s+/).includes(wanted));
  if (found.length === 1) return found[0]!.user_id;
  throw new ToolError("invalid", `${property.name}: ${found.length === 0 ? "nobody in this workspace has that name" : whole.length > 0 ? `more than one person has that name: ${whole.map((m) => JSON.stringify(withId(m))).join(", ")}. Write the one meant just so` : "more than one person has that name, so give the whole one"}`);
}

type Choice = Extract<Property, { type: "select" | "multiSelect" }>;
/** The options of an id or a name, exactly as written or else in any letter case. Two may have one name. */
function optionsOf(property: Choice, said: string): string[] {
  const { options } = property;
  for (const same of [(o: { id: string }) => o.id === said.trim(), (o: { name: string }) => o.name === said, (o: { name: string }) => plain(o.name) === plain(said)]) {
    const found = options.filter(same);
    if (found.length > 0) return found.map((o) => o.id);
  }
  const names = options.slice(0, MAX_NAMED).map((o) => JSON.stringify(o.name));
  throw new ToolError("invalid", `${property.name} has no option called ${JSON.stringify(said.slice(0, 100))}. ${names.length === 0 ? "It has no options" : `Its options are ${names.join(", ")}${options.length > MAX_NAMED ? " and others" : ""}`}`);
}

/** The one option to write. */
function optionOf(property: Choice, said: string): string {
  const [id, ...others] = optionsOf(property, said);
  if (others.length > 0) throw new ToolError("invalid", `${property.name} has more than one option called ${JSON.stringify(said.slice(0, 100))}: give the id of the one meant, from get_database`);
  return id!;
}

/** Rows' cells by their property's name, options and people by theirs; what is empty, or of a deleted property, is left out. */
export async function readCells(pool: pg.Pool, caller: Caller, properties: readonly Named[], rows: ReadonlyArray<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const members = properties.some((p) => p.property.type === "person") ? await membersOf(pool, caller) : [];
  const called = new Map<string, number>();
  for (const m of members) called.set(plain(m.name), (called.get(plain(m.name)) ?? 0) + 1);
  const people = new Map(members.map((m) => [m.user_id, m.name !== "" && called.get(plain(m.name))! > 1 ? withId(m) : m.name]));
  const ids = new Set(properties.map((p) => p.id));
  const names = new Map<string, number>();
  for (const { property } of properties) names.set(plain(property.name), (names.get(plain(property.name)) ?? 0) + 1);
  // Two of one name can only be told apart, and written to, by their ids.
  const keyOf = ({ id, property }: Named) => (names.get(plain(property.name)) === 1 && plain(property.name) !== "" && !ids.has(property.name.trim()) ? property.name : id);
  const read = ({ property }: Named, value: unknown): unknown => {
    if (property.type === "select" || property.type === "multiSelect") {
      const name = (id: unknown) => property.options.find((o) => o.id === id)?.name ?? DELETED_OPTION;
      return Array.isArray(value) ? value.map(name) : name(value);
    }
    return property.type === "person" ? (people.get(value as string) || "Someone") : value;
  };
  return rows.map((cells) => Object.fromEntries(properties.filter((p) => !isEmpty(cells[p.id])).map((p) => [keyOf(p), read(p, cells[p.id])])));
}

/**
 * Cells as a model writes them, by property id or name with options and people by name, as they are stored; or what is
 * wrong with them, while the model can still put it right. `adding`: a blank is a cell left out.
 */
export async function storedCells(pool: pg.Pool, caller: Caller, properties: readonly Named[], cells: Readonly<Record<string, unknown>>, adding: boolean): Promise<Record<string, unknown>> {
  const stored = new Map<string, unknown>();
  let members: Member[] | null = null;
  for (const [asked, value] of Object.entries(cells)) {
    const { id, property } = propertyNamed(properties, asked);
    if (stored.has(id)) throw new ToolError("invalid", `${property.name} is given twice`);
    if (COMPUTED.has(property.type)) throw new ToolError("invalid", `${property.name} is worked out by the app, so it can't be written`);
    if (adding && (isEmpty(value) || (typeof value === "string" && value.trim() === ""))) continue;
    // A small model fills in every field, and nobody asked it to clear those.
    if (value !== null && (isEmpty(value) || (typeof value === "string" && value.trim() === ""))) throw new ToolError("invalid", `${property.name} is blank here. Leave it out to keep what is there; give null only if the person asked to clear it`);
    if (property.type === "person") members ??= await membersOf(pool, caller);
    const meant = storedCell(property, value, members ?? []);
    const problem = cellProblem(property, meant, new Set((members ?? []).map((m) => m.user_id)));
    if (problem !== null) throw new ToolError("invalid", problem);
    stored.set(id, meant);
  }
  return Object.fromEntries(stored);
}

function storedCell(property: Property, written: unknown, members: readonly Member[]): unknown {
  // An option may be called 2026.
  const named = (v: unknown) => (typeof v === "number" ? String(v) : v);
  const value = property.type === "select" || property.type === "multiSelect" ? named(written) : written;
  if (value === null) return value;
  const text = typeof value === "string" ? value.trim() : null;
  switch (property.type) {
    case "select":
      return typeof value === "string" ? optionOf(property, value) : value;
    case "multiSelect": {
      const said = Array.isArray(value) ? value : typeof value !== "string" ? null : property.options.some((o) => o.id === text || plain(o.name) === plain(value)) ? [value] : value.split(",");
      return said === null ? value : [...new Set(said.map(named).map((v) => (typeof v === "string" ? optionOf(property, v.trim()) : v)))];
    }
    case "person":
      return text === null ? value : personOf(members, property, text);
    case "number":
      return numberOf(value) ?? value;
    case "checkbox":
      return yesOrNo(value) ?? value;
    case "date":
    case "url":
      return text ?? value;
    default:
      return typeof value === "number" ? String(value) : value;
  }
}

/** A plain number, which may come as text. */
const numberOf = (value: unknown): number | null => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()) ? Number(value) : NaN;
  return Number.isFinite(n) ? n : null;
};
const yesOrNo = (value: unknown): boolean | null => {
  if (typeof value === "boolean") return value;
  const said = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ["true", "yes", "checked"].includes(said) ? true : ["false", "no", "unchecked"].includes(said) ? false : null;
};

/** How a row's value may be compared. */
export const OPERATORS = ["=", "!=", "<", "<=", ">", ">=", "contains", "empty", "not empty"] as const;
type Operator = (typeof OPERATORS)[number];
/** Two conditions as they are written: some models are only told that `where` is a list, and not of what. */
export const WHERE_EXAMPLE = '[{"property":"Status","operator":"!=","value":"Done"},{"property":"Due","operator":"<","value":"2026-12-28"}]';
/** At most this many conditions at once: a row must meet them all. */
export const MAX_WHERE = 10;
/** The longest text a condition compares with. */
const MAX_VALUE = 1_000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Which rows meet every one of `where`'s conditions, as SQL over the row's page `p` and its values `v`. Everything a
 * caller wrote goes in `values`, numbered on from `from`; the SQL has only the words here.
 */
export async function matching(pool: pg.Pool, caller: Caller, properties: readonly Named[], where: unknown, from: number): Promise<{ sql: string; values: unknown[] } | null> {
  if (where === undefined) return null;
  if (!Array.isArray(where) || where.length > MAX_WHERE) throw new ToolError("invalid", `\`where\` is a list of at most ${MAX_WHERE} conditions, such as ${WHERE_EXAMPLE}`);
  if (where.length === 0) return null;
  const values: unknown[] = [];
  const given = (value: unknown) => `$${from + values.push(value) - 1}`;
  const parts: string[] = [];
  let members: Member[] | null = null;
  for (const one of where) {
    const { property: asked, operator: said, value: against } = (typeof one === "object" && one !== null ? one : {}) as { property?: unknown; operator?: unknown; value?: unknown };
    if (!(OPERATORS as readonly unknown[]).includes(said)) throw new ToolError("invalid", `a condition has a property, an operator (one of ${OPERATORS.join(", ")}) and a value, such as ${WHERE_EXAMPLE}`);
    const test = said as Operator;
    // The title is no property, but it's what people call a row by.
    const titled = typeof asked === "string" && plain(asked) === "title" && !properties.some((p) => plain(p.property.name) === "title");
    const { id, property } = titled ? { id: "", property: null } : propertyNamed(properties, asked, ". For the row's title, name `title`");
    if (property !== null && COMPUTED.has(property.type)) throw new ToolError("invalid", `${property.name} is worked out on people's devices, so rows can't be found by it here. Tell the person so`);
    const key = titled ? "" : given(id);
    const cell = `v.cells->${key}::text`;
    const text = titled ? "p.title" : `v.cells->>${key}::text`;
    const name = property?.name ?? "The title";
    if (test === "empty" || test === "not empty") {
      const empty = titled ? "btrim(p.title) = ''" : `COALESCE(${cell} IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb), true)`;
      parts.push(test === "empty" ? empty : `NOT (${empty})`);
      continue;
    }
    // Postgres holds no NUL, so none can be found.
    const value = typeof against === "string" ? against.replaceAll("\0", "") : against;
    if (isEmpty(value) || (typeof value === "string" && value.trim() === "")) throw new ToolError("invalid", `${name}: say what to compare with, or use the operator "empty"`);
    if (typeof value === "object") throw new ToolError("invalid", `${name}: compare with one value. For either of two, ask twice`);
    const words = String(value).normalize("NFC").trim();
    if (words.length > MAX_VALUE) throw new ToolError("invalid", `${name}: compare with at most ${MAX_VALUE} characters`);
    const only = (tests: readonly Operator[]) => {
      if (!tests.includes(test)) throw new ToolError("invalid", `${name} can be compared with ${tests.join(", ")}, empty or not empty`);
    };
    const not = test === "!=" ? "NOT " : "";
    switch (property?.type ?? "text") {
      case "number": {
        only(["=", "!=", "<", "<=", ">", ">="]);
        const n = numberOf(value);
        if (n === null) throw new ToolError("invalid", `${name}: compare with a plain number, such as 1200 or 0.25`);
        parts.push(`${not}COALESCE(CASE WHEN jsonb_typeof(${cell}) = 'number' THEN (${text})::numeric END ${not === "" ? test : "="} ${given(String(n))}::numeric, false)`);
        break;
      }
      case "date": {
        only(["=", "!=", "<", "<=", ">", ">="]);
        const day = words.slice(0, 10);
        if (!DAY.test(day) || Number.isNaN(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) throw new ToolError("invalid", `${name}: compare with a day, as YYYY-MM-DD`);
        // By the day as it was written, as the groups of a summary are.
        parts.push(`${not}COALESCE(left(NULLIF(${text}, ''), 10) COLLATE "C" ${not === "" ? test : "="} ${given(day)}::text COLLATE "C", false)`);
        break;
      }
      case "checkbox": {
        only(["=", "!="]);
        const checked = yesOrNo(value);
        if (checked === null) throw new ToolError("invalid", `${name}: compare with true or false`);
        parts.push(`${not}(COALESCE(${cell} = 'true'::jsonb, false) = ${given(checked)}::boolean)`);
        break;
      }
      case "select":
      case "multiSelect": {
        only(["=", "!=", "contains"]);
        const choice = property as Choice;
        const ids = test === "contains" ? choice.options.filter((o) => plain(o.name).includes(plain(words))).map((o) => o.id) : optionsOf(choice, words);
        parts.push(`${not}COALESCE(${choice.type === "select" ? `${text} = ANY(${given(ids)}::text[])` : `${cell} ?| ${given(ids)}::text[]`}, false)`);
        break;
      }
      case "person": {
        only(["=", "!=", "contains"]);
        members ??= await membersOf(pool, caller);
        parts.push(`${not}COALESCE(${text} = ${given(personOf(members, property!, words))}::text, false)`);
        break;
      }
      default: {
        only(["=", "!=", "contains"]);
        const read = `lower(btrim(normalize(COALESCE(${text}, ''), NFC)))`;
        const wanted = `lower(${given(words)}::text)`;
        parts.push(test === "contains" ? `position(${wanted} IN ${read}) > 0` : `${not}(${read} = ${wanted})`);
      }
    }
  }
  return { sql: parts.map((p) => `(${p})`).join(" AND "), values };
}

import type { Property } from "./index.ts";

/**
 * Database cells, checked and converted without touching the database (docs/design/m3-databases.md, "Writes"; M3 PR 2).
 * `checkCell` says whether a value may be stored in a property's cell; `convertCell` turns a stored value of one type
 * into another type's, or says it can't, so a type change keeps what it can't convert in the row's `unconverted` map.
 */

/** The longest text cell, in UTF-16 units. */
export const MAX_TEXT = 10_000;
/** The longest web address. */
export const MAX_URL = 2_000;

/** Types whose cells a person writes. Formulas and rollups are computed on the device; relations are edges. */
export const WRITABLE = ["text", "number", "select", "multiSelect", "date", "checkbox", "person", "url"] as const;
export type WritableType = (typeof WRITABLE)[number];
export const isWritable = (p: Property): p is Extract<Property, { type: WritableType }> => (WRITABLE as readonly string[]).includes(p.type);

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
/** A plain decimal, as a person types one or `String(n)` writes one: no hex, no blanks, no "Infinity". */
const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;

function isUrl(value: string): boolean {
  if (value.length > MAX_URL) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:";
  } catch {
    return false;
  }
}

/**
 * Why `value` can't go in `property`'s cell, or null if it can. null clears a cell of any writable type. `members` are
 * the workspace's people, for person cells.
 */
export function cellProblem(property: Property | undefined, value: unknown, members: ReadonlySet<string>): string | null {
  if (!property || property.deletedAt !== null) return "no such property";
  if (!isWritable(property)) return `${property.type} cells aren't written directly`;
  if (value === null) return null;
  const ok = ((): boolean => {
    switch (property.type) {
      case "text":
        return typeof value === "string" && value.length <= MAX_TEXT && value.isWellFormed();
      case "number":
        return typeof value === "number" && Number.isFinite(value);
      case "checkbox":
        return typeof value === "boolean";
      case "date":
        return typeof value === "string" && DATE.test(value) && !Number.isNaN(Date.parse(value));
      case "url":
        return typeof value === "string" && isUrl(value);
      case "person":
        return typeof value === "string" && members.has(value);
      case "select":
        return typeof value === "string" && property.options.some((o) => o.id === value);
      case "multiSelect": {
        const ids = new Set(property.options.map((o) => o.id));
        return Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string" && ids.has(v)) && new Set(value).size === value.length;
      }
    }
  })();
  if (ok) return null;
  const expected: Record<WritableType, string> = {
    text: `text of at most ${MAX_TEXT} characters`,
    number: "a finite number",
    checkbox: "true or false",
    date: "a date",
    url: "a web address",
    person: "a person in this workspace",
    select: "one of its options",
    multiSelect: "one or more of its options, each once",
  };
  return `${property.name}: ${expected[property.type]} expected`;
}

type Select = Extract<Property, { type: "select" | "multiSelect" }>;

/** An option of `to` for an option id of `from`: the same id, or else the same name. */
function option(from: Select, id: string, to: Select): string | undefined {
  if (to.options.some((o) => o.id === id)) return id;
  const name = from.options.find((o) => o.id === id)?.name;
  return to.options.find((o) => o.name === name)?.id;
}

/** A stored value as text, as a person would read it. */
function asText(from: Property, value: unknown): string {
  if (from.type === "select") return from.options.find((o) => o.id === value)?.name ?? "";
  if (from.type === "multiSelect") return (value as string[]).map((id) => from.options.find((o) => o.id === id)?.name ?? "").join(", ");
  return String(value);
}

/** Text read as a value of `to`, or undefined. */
function fromText(text: string, to: Property, members: ReadonlySet<string>): unknown {
  const t = text.trim();
  switch (to.type) {
    case "text":
      return text.length <= MAX_TEXT ? text : undefined;
    case "number":
      return NUMBER.test(t) && Number.isFinite(Number(t)) ? Number(t) : undefined;
    case "checkbox": {
      const lower = t.toLowerCase();
      if (["true", "yes", "1"].includes(lower)) return true;
      if (["false", "no", "0"].includes(lower)) return false;
      return undefined;
    }
    case "date":
      return DATE.test(t) && !Number.isNaN(Date.parse(t)) ? t : undefined;
    case "url":
      return isUrl(t) ? t : undefined;
    case "person":
      return members.has(t) ? t : undefined;
    case "select":
      return to.options.find((o) => o.name === t)?.id;
    case "multiSelect": {
      const names = t.split(",").map((n) => n.trim());
      const ids = names.map((n) => to.options.find((o) => o.name === n)?.id);
      return ids.every((id) => id !== undefined) && new Set(ids).size === ids.length ? ids : undefined;
    }
    default:
      return undefined;
  }
}

export type Converted = { readonly ok: true; readonly value: unknown } | { readonly ok: false };
const NO: Converted = { ok: false };

/**
 * A stored value of `from` as a value of `to`: through the options for select to select, and through text otherwise,
 * so a number written as text comes back the same number. null converts to null. A result always passes `cellProblem`.
 */
export function convertCell(from: Property, to: Property, value: unknown, members: ReadonlySet<string>): Converted {
  if (value === null) return { ok: true, value: null };
  if (!isWritable(from) || !isWritable(to)) return NO;
  let out: unknown;
  if ((from.type === "select" || from.type === "multiSelect") && (to.type === "select" || to.type === "multiSelect")) {
    const ids = (from.type === "select" ? [value as string] : (value as string[])).map((id) => option(from, id, to));
    if (ids.some((id) => id === undefined)) return NO;
    out = to.type === "multiSelect" ? [...new Set(ids)] : ids.length === 1 ? ids[0] : undefined;
  } else if (from.type === "checkbox" && to.type === "number") {
    out = value ? 1 : 0;
  } else {
    out = fromText(asText(from, value), to, members);
  }
  return out !== undefined && cellProblem(to, out, members) === null ? { ok: true, value: out } : NO;
}

/** A value a type change set aside, with the property it was valid for, so it can come back. */
export type Unconverted = { property: Property; value: unknown };

/** One row's cell after a type change: its value now, and what it keeps aside. Pure, for the property tests. */
export function convertOne(current: Property, next: Property, cell: unknown, kept: Unconverted | null, members: ReadonlySet<string>): { cell: unknown; kept: Unconverted | null } {
  if (cell !== null) {
    const c = convertCell(current, next, cell, members);
    return c.ok ? { cell: c.value, kept: null } : { cell: null, kept: { property: current, value: cell } };
  }
  if (kept === null) return { cell: null, kept: null };
  const back = convertCell(kept.property, next, kept.value, members);
  return back.ok ? { cell: back.value, kept: null } : { cell: null, kept };
}


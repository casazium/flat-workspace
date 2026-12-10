import type { Property } from "@workspace/schema";
import { cellProblem, isWritable, MAX_TEXT } from "@workspace/schema/cells";

/**
 * How the table shows a cell and reads what a person types into one (M3 PR 3). The value rules are the server's own
 * (`@workspace/schema/cells`), so a value this accepts is one the server takes; the server still checks it.
 */

/** Someone a person cell can name: the workspace's people, as the device holds them. */
export type Person = { id: string; name: string };

const numbers = new Intl.NumberFormat(undefined, { maximumFractionDigits: 10 });
const percents = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 10 });
const amounts = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const days = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const times = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

const personName = (people: readonly Person[], id: string): string => {
  const name = people.find((p) => p.id === id)?.name;
  return name === undefined || name.trim() === "" ? "Someone" : name;
};
const optionName = (property: Property, id: string): string | undefined => ("options" in property ? property.options.find((o) => o.id === id)?.name : undefined);

/** Whether a stored value is one this property's type holds: until the server converts a type change, some aren't. */
export const fits = (property: Property, value: unknown, people: readonly Person[]): boolean =>
  value === null || value === undefined || cellProblem(property, value, new Set(people.map((p) => p.id))) === null;

/** A value as text, for a cell of its own type. A value of another type (a type change not yet converted) reads plainly. */
export function cellText(property: Property, value: unknown, people: readonly Person[]): string {
  if (value === null || value === undefined) return "";
  switch (property.type) {
    case "number":
      if (typeof value !== "number") break;
      return property.format === "percent" ? percents.format(value) : property.format === "currency" ? amounts.format(value) : numbers.format(value);
    case "checkbox":
      if (typeof value !== "boolean") break;
      return value ? "Yes" : "No";
    case "date": {
      if (typeof value !== "string" || Number.isNaN(Date.parse(value))) break;
      return value.length === 10 ? days.format(new Date(`${value}T00:00:00Z`)) : times.format(new Date(value));
    }
    case "person":
      if (typeof value !== "string") break;
      return personName(people, value);
    case "select":
      if (typeof value !== "string") break;
      return optionName(property, value) ?? "";
    case "multiSelect":
      if (!Array.isArray(value)) break;
      return value.map((id) => optionName(property, String(id)) ?? "").filter((n) => n !== "").join(", ");
    default:
      break;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

/** What an editor starts with: the value as a person would type it. */
export function editText(property: Property, value: unknown, people: readonly Person[]): string {
  if (value === null || value === undefined) return "";
  if (property.type === "number" && typeof value === "number") return String(value);
  if (property.type === "date" && typeof value === "string") return value.slice(0, 10);
  return cellText(property, value, people);
}

export type Parsed = { readonly ok: true; readonly value: unknown; readonly newOptions: readonly string[] } | { readonly ok: false; readonly problem: string };
const ok = (value: unknown, newOptions: readonly string[] = []): Parsed => ({ ok: true, value, newOptions });
const no = (problem: string): Parsed => ({ ok: false, problem });

/**
 * What a person typed, as a cell's value: blank clears it. Option names that a select doesn't have yet are listed in
 * `newOptions` and stand for themselves in the value, by name, until the option is made (`withOptions`).
 */
export function parseCell(property: Property, text: string, people: readonly Person[]): Parsed {
  if (!isWritable(property)) return no(`${property.name} isn't edited here.`);
  const t = text.trim();
  if (t === "" && property.type !== "text") return ok(null);
  switch (property.type) {
    case "text":
      if (text === "") return ok(null);
      return text.length > MAX_TEXT ? no(`Text can be at most ${MAX_TEXT.toLocaleString()} characters.`) : ok(text);
    case "number": {
      // Grouping commas and spaces as people type them; the server takes a plain decimal.
      const plain = t.replace(/[,\s]/g, "").replace(/%$/, "");
      const n = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(plain) ? Number(plain) : Number.NaN;
      if (!Number.isFinite(n)) return no("Enter a number.");
      return ok(property.format === "percent" && t.endsWith("%") ? n / 100 : n);
    }
    case "checkbox": {
      const lower = t.toLowerCase();
      if (["yes", "true", "1", "x"].includes(lower)) return ok(true);
      if (["no", "false", "0"].includes(lower)) return ok(false);
      return no("Enter yes or no.");
    }
    case "date":
      return /^\d{4}-\d{2}-\d{2}$/.test(t) && !Number.isNaN(Date.parse(`${t}T00:00:00Z`)) && new Date(`${t}T00:00:00Z`).toISOString().startsWith(t)
        ? ok(t)
        : no("Enter a date as year-month-day.");
    case "url": {
      const address = /^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`;
      return cellProblem(property, address, new Set()) === null ? ok(address) : no("Enter a web address.");
    }
    case "person": {
      const found = people.find((p) => p.name === t) ?? people.find((p) => p.name.toLowerCase() === t.toLowerCase());
      return found === undefined ? no(`Nobody in this workspace is called ${t}.`) : ok(found.id);
    }
    case "select": {
      const found = property.options.find((o) => o.name === t);
      return found === undefined ? ok(t, [t]) : ok(found.id);
    }
    case "multiSelect": {
      const names = [...new Set(t.split(",").map((n) => n.trim()).filter((n) => n !== ""))];
      if (names.length === 0) return ok(null);
      const ids = names.map((n) => property.options.find((o) => o.name === n)?.id ?? n);
      return ok(ids, names.filter((n) => !property.options.some((o) => o.name === n)));
    }
  }
}

/** Words for a property's type, as menus show them. */
export const TYPE_NAMES: Record<Property["type"], string> = {
  text: "Text",
  number: "Number",
  select: "Select",
  multiSelect: "Multi-select",
  date: "Date",
  checkbox: "Checkbox",
  person: "Person",
  url: "Web address",
  relation: "Relation",
  formula: "Formula",
  rollup: "Rollup",
};

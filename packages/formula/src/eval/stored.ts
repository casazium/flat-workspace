import type { Property } from "@workspace/schema";
import { convertedSize, UNCHARGED } from "./convert.ts";
import { decodeDay, decodeInstant } from "./filter.ts";
import type { FuelSink } from "./fuel.ts";
import { nfc } from "./unicode.ts";
import { DATE_EMPTY, EMPTY, errorValue, makeList, type Scalar, type Value } from "./value.ts";

/**
 * Reading stored values (design section 9a). `evaluate` and views read through the same prepared reader, so a cell and
 * the view that shows it agree on every stored value. Per-property work, such as normalizing select option names, is
 * done once when the reader is prepared, never per row.
 */

/** What a row stores for one property. Person values are display names the caller has already resolved. */
export type StoredValue = null | string | number | boolean | readonly string[];

/** A property that holds a stored value: not computed, and not a relation, whose value is its edges. */
export type StoredProperty = Exclude<Property, { type: "formula" | "rollup" | "relation" }>;

/** A stored value as a formula sees it, charging the cell before any work that grows with the value. */
export type MeteredReader = (raw: StoredValue, cx: FuelSink) => Value;

/**
 * The text a scalar holds (`walked`) or becomes (`converted`), measured without walking it: UTF-16 length, an upper
 * bound on code points, so the charge always comes before any work that grows with the text.
 */
const scalarTextSize = (value: Value, converted: boolean) => (converted ? convertedSize(value) : typeof value === "string" ? value.length : 0);

const CHUNK = 1024;

/**
 * A value's size, paid before anything walks it: `listItem` per List item, and text fuel on its text (each List item
 * adds 2 for its separator when the List is converted to text). `text` is "walked" for the text it already holds,
 * "converted" when it will be turned into text, or "none". Long Lists are paid in chunks as their items are visited, so
 * measuring never runs ahead.
 */
export function chargeSize(values: readonly Value[], cx: FuelSink, text: "walked" | "converted" | "none" = "walked"): void {
  const converted = text === "converted";
  let items = 0;
  let size = 0;
  const flush = () => {
    if (items > 0) cx.charge("listItem", items);
    if (size > 0) cx.chargeText(size);
    items = 0;
    size = 0;
  };
  for (const value of values) {
    if (typeof value === "object" && value.t === "list") {
      for (const item of value.items) {
        items++;
        // A separator is text only when the List becomes text.
        if (text !== "none") size += scalarTextSize(item, converted) + (converted ? 2 : 0);
        if (items >= CHUNK) flush();
      }
    } else if (text !== "none") size += scalarTextSize(value, converted);
  }
  flush();
}

/** A stored array, charged like a List of its entries: an item each, and the text of those that are strings. */
const asList = (raw: readonly unknown[]): Value => ({ t: "list", items: raw as Scalar[] });

/** Option names by id, normalized once. The first option with an id wins, as the schema forbids duplicates. */
function optionNames(property: Extract<Property, { type: "select" | "multiSelect" }>): Map<string, string> {
  const names = new Map<string, string>();
  for (const option of property.options) if (!names.has(option.id)) names.set(option.id, nfc(option.name, UNCHARGED));
  return names;
}

export const isStoredProperty = (property: Property): property is StoredProperty => property.type !== "formula" && property.type !== "rollup" && property.type !== "relation";

/** The metered reader `evaluate` uses. Throws `RangeError` for a property that has no stored value. */
export function prepareMeteredReader(property: Property): MeteredReader {
  if (!isStoredProperty(property)) throw new RangeError(`a ${property.type} property has no stored value`);
  switch (property.type) {
    case "text":
    case "url":
      return (raw, cx) => {
        if (raw === null || raw === "") return EMPTY;
        if (typeof raw !== "string") return errorValue("#VALUE!");
        cx.chargeText(raw.length);
        return nfc(raw, cx.chargeComplex);
      };
    case "number":
      return (raw) => {
        if (raw === null) return EMPTY;
        return typeof raw === "number" && Number.isFinite(raw) ? (raw === 0 ? 0 : raw) : errorValue("#VALUE!");
      };
    case "checkbox":
      return (raw) => raw === true;
    case "date":
      return (raw, cx) => {
        if (raw === null) return DATE_EMPTY;
        if (typeof raw !== "string") return errorValue("#VALUE!");
        cx.chargeText(raw.length);
        return decodeDay(raw) ?? decodeInstant(raw) ?? errorValue("#VALUE!");
      };
    case "select": {
      const names = optionNames(property);
      return (raw, cx) => {
        if (typeof raw !== "string") return EMPTY;
        cx.chargeText(raw.length);
        return names.get(raw) ?? EMPTY;
      };
    }
    case "multiSelect": {
      const names = optionNames(property);
      return (raw, cx) => {
        if (raw === null) return EMPTY;
        if (!Array.isArray(raw)) return errorValue("#VALUE!");
        chargeSize([asList(raw)], cx);
        const found: Scalar[] = [];
        for (const id of raw) {
          const name = names.get(id);
          if (name !== undefined) found.push(name);
        }
        return makeList(found);
      };
    }
    case "person":
      return (raw, cx) => {
        if (raw === null) return EMPTY;
        if (!Array.isArray(raw) || !raw.every((name) => typeof name === "string")) return errorValue("#VALUE!");
        chargeSize([asList(raw)], cx);
        return makeList(raw.map((name) => nfc(name, cx.chargeComplex)));
      };
  }
}

/** Views read outside any cell, so nothing is charged. */
export const UNMETERED: FuelSink = { charge: () => {}, chargeText: () => {}, chargeSearch: () => {}, chargeComplex: UNCHARGED };

/**
 * A reader for one stored property, prepared once and used for every row: `(raw) => Value`, exactly what a formula
 * reading that property sees. Throws `RangeError` for a formula, rollup or relation property, which have no stored
 * value; a view reads those through `cellValue` and `filterCellOf`.
 */
export function prepareStoredReader(property: Property): (raw: StoredValue) => Value {
  const read = prepareMeteredReader(property);
  return (raw) => read(raw, UNMETERED);
}

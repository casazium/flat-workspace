import { TITLE_REF, type Property } from "@workspace/schema";
import { isWritable } from "@workspace/schema/cells";
import type { DatabaseRow } from "../rows/databases.ts";
import { cellText, fits, type Person } from "./cells.ts";
import type { Computed } from "./computed.ts";
import { COLUMN_WIDTH, PHONE_TITLE_WIDTH, TITLE_WIDTH } from "./grid.ts";

/**
 * How wide a table's columns are (decision 0161; docs/design/column-widths.md): what a view holds, kept between the
 * bounds here, and the width that fits what a column shows.
 */
export const MIN_WIDTH = 60;
export const MAX_WIDTH = 800;
/** The names' column also holds the drag handle, Open and ×. */
export const MIN_TITLE_WIDTH = 160;
/** What the names' column, which stays in place, always leaves for the others. */
export const BESIDE_TITLE = 120;
/** One press of Narrower or Wider, or of Shift+Alt with an arrow. */
export const WIDTH_STEP = 20;
/** Rows measured to fit a column, besides those drawn. */
export const FIT_ROWS = 2_000;

/** Widths by property, `title` for the names' column; null puts a column back to the usual width. */
export type Widths = Readonly<Record<string, number>>;
export type WidthChanges = Readonly<Record<string, number | null>>;
/** Changes a column's width; `now` when nothing more is coming, so it can be saved at once. */
export type OnWidth = (column: string, width: number | null, now: boolean) => void;

const usual = (column: string) => (column === TITLE_REF ? TITLE_WIDTH : COLUMN_WIDTH);
/** A width within the bounds a column has, in whole pixels; the usual one for anything that isn't a number. */
export function bounded(column: string, width: number): number {
  if (!Number.isFinite(width)) return usual(column);
  return Math.min(MAX_WIDTH, Math.max(column === TITLE_REF ? MIN_TITLE_WIDTH : MIN_WIDTH, Math.round(width)));
}

/** How wide a column is drawn in a table `room` pixels wide: on a phone, never wider than fits beside the names. */
export function drawnWidth(column: string, widths: Widths, room: number, phone: boolean): number {
  const stored = Object.hasOwn(widths, column) ? widths[column]! : undefined;
  if (column === TITLE_REF) return phone ? PHONE_TITLE_WIDTH : Math.min(bounded(column, stored ?? TITLE_WIDTH), Math.max(MIN_TITLE_WIDTH, room - BESIDE_TITLE));
  if (stored === undefined) return COLUMN_WIDTH;
  return phone ? Math.min(bounded(column, stored), Math.max(MIN_WIDTH, room - PHONE_TITLE_WIDTH)) : bounded(column, stored);
}

/** What a view holds by column, its widths or its totals, with `changes` made. */
export function withChanges<T>(held: Readonly<Record<string, T>>, changes: Readonly<Record<string, T | null>>): Record<string, T> {
  const next = new Map(Object.entries(held));
  for (const [column, value] of Object.entries(changes)) {
    if (value === null) next.delete(column);
    else next.set(column, value);
  }
  return Object.fromEntries(next);
}

/** The text a cell shows, in pieces: one, or one for each chip. */
export function shownText(property: Property, row: DatabaseRow, people: readonly Person[], computed: Computed | null): { pieces: string[]; chips: boolean } {
  const value = row.cells[property.id] ?? null;
  const kept = row.unconverted[property.id];
  if (value === null && kept !== undefined) return { pieces: [cellText(kept.property, kept.value, people)], chips: false };
  if (!isWritable(property)) {
    if (computed === null) return { pieces: ["—"], chips: false };
    if (property.type === "relation") return { pieces: computed.links(row.id, property.id).map((l) => l.title || "Untitled"), chips: true };
    return { pieces: [computed.text(row.id, property)], chips: false };
  }
  if (!fits(property, value, people)) return { pieces: [typeof value === "string" ? value : JSON.stringify(value)], chips: false };
  if (property.type === "checkbox" || value === null) return { pieces: [], chips: false };
  if (property.type === "select" || property.type === "multiSelect") {
    const ids: unknown[] = Array.isArray(value) ? value : [value];
    return { pieces: ids.flatMap((id) => property.options.find((o) => o.id === id)?.name ?? []), chips: true };
  }
  return { pieces: [cellText(property, value, people)], chips: false };
}

/** Text's width in a font, without drawing it; a guess where there is no canvas. */
export type Measure = (text: string, font: string) => number;
export function textMeasure(): Measure {
  const context = document.createElement("canvas").getContext("2d");
  if (context === null) return (text) => text.length * 8;
  let last = "";
  return (text, font) => {
    if (font !== last) context.font = last = font;
    return context.measureText(text).width;
  };
}
/** Beyond this, a text is wider than any column. */
const LONGEST = 400;

export type Fonts = { cell: string; chip: string; heading: string };
/** A cell's padding and line, one chip's padding, and the space between two. */
const CELL_SPACE = 18;
const CHIP_SPACE = 12;
const CHIP_GAP = 4;
/** Left beside a web address, where a click opens the cell (styles.css). */
const LINK_SPACE = 32;

/** The width that shows a column's name and each of `rows`' values whole, within the bounds. */
export function fitWidth(property: Property, rows: Iterable<DatabaseRow>, people: readonly Person[], computed: Computed | null, fonts: Fonts, measure: Measure): number {
  let widest = measure(property.name.slice(0, LONGEST), fonts.heading);
  for (const row of rows) {
    const { pieces, chips } = shownText(property, row, people, computed);
    let width = chips ? Math.max(0, pieces.length - 1) * CHIP_GAP : 0;
    for (const piece of pieces) width += measure(piece.slice(0, LONGEST), chips ? fonts.chip : fonts.cell) + (chips ? CHIP_SPACE : 0);
    if (property.type === "url" && pieces.length > 0) width += LINK_SPACE;
    if (width > widest) widest = width;
  }
  return bounded(property.id, Math.ceil(widest) + CELL_SPACE);
}

/** The width that shows each of `titles` whole beside what else a name's cell holds, `beside` pixels of it. */
export function fitTitleWidth(titles: Iterable<string>, beside: number, font: string, measure: Measure): number {
  let widest = 0;
  for (const title of titles) widest = Math.max(widest, measure(title.slice(0, LONGEST), font));
  return bounded(TITLE_REF, Math.ceil(widest) + beside + 2);
}

/** What a cell clips itself, inside it: each cuts off its own text. */
const CLIPPED = ".computed, .chips, .kept, .row-title, .column-name, .total, a";
/** The whole text of a table's cell when some of it is cut off, for its tooltip; null when all of it shows. */
export function cutOff(cell: HTMLElement): string | null {
  const parts = [cell, ...cell.querySelectorAll<HTMLElement>(CLIPPED)];
  if (!parts.some((el) => el.scrollWidth > el.clientWidth && el.clientWidth > 0)) return null;
  const chips = [...cell.querySelectorAll(".chip")].map((c) => c.textContent);
  const text = chips.length > 0 ? chips.join(", ") : ((cell.querySelector(".row-title, .column-name") ?? cell).textContent ?? "");
  return text.trim() === "" ? null : text;
}

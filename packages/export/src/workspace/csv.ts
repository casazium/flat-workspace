/**
 * A table as CSV (RFC 4180) for spreadsheets (docs/design/workspace-export.md, "Databases"): UTF-8 with a byte-order
 * mark so spreadsheets read it as UTF-8, lines ended by CRLF, and a field quoted when it holds a comma, quote, line
 * break or space at an edge.
 *
 * A spreadsheet runs a field starting with `=`, `+`, `-`, `@`, a tab or a carriage return as a formula, so such a field
 * gets a leading `'`, which spreadsheets read as "this is text". A number is written as it is, negative or not: it
 * isn't text and runs nothing. `_exact` keeps every value as stored, so the way back never reads these.
 */

const BOM = "\uFEFF";
/** What a spreadsheet may run: the usual four, their full-width forms, and a leading tab or line break. */
const RISKY = /^[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;
const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** A field as a spreadsheet should read it. */
export function guard(field: string): string {
  return RISKY.test(field) && !NUMBER.test(field) ? `'${field}` : field;
}

/** A field quoted if it needs to be. */
export function quote(field: string): string {
  return /[",\r\n]|^\s|\s$/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
}

export function encodeCsv(rows: readonly (readonly string[])[]): string {
  return BOM + rows.map((row) => row.map((field) => quote(guard(field))).join(",")).join("\r\n") + "\r\n";
}

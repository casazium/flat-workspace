import { because, type Reason } from "../reasons.ts";
import type { Property } from "@workspace/schema";
import { LIMITS } from "../limits.ts";
import { extension, stem } from "../paths.ts";
import { Reporter } from "../report.ts";
import { clean, idOf } from "../text.ts";
import { bracketedCell, reportInCell } from "../brackets.ts";
import { ReaderLimit, type ImportColumn, type ImportRow, type JsonValue, type ParsedDatabase } from "../types.ts";
import { inferColumn, parseNumber } from "./infer.ts";
import { sanitizeName, withSuffix } from "./names.ts";

/** An RFC 4180 scanner (design section 9). Linear time, and every irregularity is reported, never guessed past. */

export type ScanIssue = { kind: "text-after-quote" | "unterminated-quote"; row: number };
export type Scanned = { rows: string[][]; raw: string[][]; issues: ScanIssue[]; truncated: boolean };

export function scanCsv(text: string, delimiter: string, maxRows = Number.POSITIVE_INFINITY): Scanned {
  const rows: string[][] = [];
  const raws: string[][] = [];
  const issues: ScanIssue[] = [];
  const d = delimiter.charCodeAt(0);
  const n = text.length;
  let i = 0;
  let row: string[] = [];
  let raw: string[] = [];
  let cells = 0;
  let truncated = false;
  const isEol = (c: number) => c === 10 || c === 13;
  const endRow = () => {
    rows.push(row);
    raws.push(raw);
    if (rows.length > LIMITS.csvRows) throw new ReaderLimit(`more than ${LIMITS.csvRows} rows`);
    if (row.length > LIMITS.csvColumns) throw new ReaderLimit(`more than ${LIMITS.csvColumns} columns`);
    row = [];
    raw = [];
  };
  const pushCell = (value: string, source: string) => {
    if (++cells > LIMITS.csvCells) throw new ReaderLimit(`more than ${LIMITS.csvCells} cells`);
    row.push(value);
    raw.push(source);
  };
  while (i < n) {
    const start = i;
    let value: string;
    let source: string;
    if (text.charCodeAt(i) === 34) {
      const parts: string[] = [];
      let at = i + 1;
      let closed = false;
      for (;;) {
        const q = text.indexOf('"', at);
        if (q === -1) {
          parts.push(text.slice(at));
          i = n;
          break;
        }
        parts.push(text.slice(at, q));
        if (text.charCodeAt(q + 1) === 34) {
          parts.push('"');
          at = q + 2;
        } else {
          i = q + 1;
          closed = true;
          break;
        }
      }
      if (!closed) issues.push({ kind: "unterminated-quote", row: rows.length });
      const tailStart = i;
      while (i < n && text.charCodeAt(i) !== d && !isEol(text.charCodeAt(i))) i++;
      value = parts.join("");
      source = value;
      if (i > tailStart) {
        value += text.slice(tailStart, i);
        source = text.slice(start, i);
        issues.push({ kind: "text-after-quote", row: rows.length });
      }
    } else {
      while (i < n && text.charCodeAt(i) !== d && !isEol(text.charCodeAt(i))) i++;
      value = text.slice(start, i);
      source = value;
    }
    pushCell(value, source);
    if (i >= n) break;
    const c = text.charCodeAt(i);
    if (c === d) {
      i++;
      if (i >= n) pushCell("", ""); // a trailing delimiter means one more empty field
      else if (isEol(text.charCodeAt(i))) {
        pushCell("", "");
        i += text.charCodeAt(i) === 13 && text.charCodeAt(i + 1) === 10 ? 2 : 1;
        endRow();
        if (rows.length >= maxRows) {
          truncated = true;
          return { rows, raw: raws, issues, truncated };
        }
      }
      continue;
    }
    i += c === 13 && text.charCodeAt(i + 1) === 10 ? 2 : 1;
    endRow();
    if (rows.length >= maxRows) {
      truncated = true;
      return { rows, raw: raws, issues, truncated };
    }
    // A blank line is a row with one empty cell, except a line ending at the very end of the file.
    while (i < n && isEol(text.charCodeAt(i))) {
      pushCell("", "");
      i += text.charCodeAt(i) === 13 && text.charCodeAt(i + 1) === 10 ? 2 : 1;
      endRow();
      if (rows.length >= maxRows) {
        truncated = true;
        return { rows, raw: raws, issues, truncated };
      }
    }
  }
  if (row.length > 0) endRow();
  return { rows, raw: raws, issues, truncated };
}

const DELIMITERS = [",", ";", "\t", "|"] as const;

export type Detected = { delimiter: string; sure: boolean; oneColumn: boolean; note?: string };

/**
 * The delimiter, or one column. No threshold separates every ragged table from every comma-rich paragraph, so
 * a doubtful reading is still chosen but `sure` is false, and the report says what else it could have been.
 */
export function detectDelimiter(text: string): Detected {
  const scored: { delimiter: string; share: number; clean: boolean; fit: number }[] = [];
  let rejected: string | null = null;
  for (const delimiter of DELIMITERS) {
    let sample: Scanned;
    try {
      sample = scanCsv(text, delimiter, 100);
    } catch (error) {
      if (error instanceof ReaderLimit) continue; // this reading is impossible, not the file
      throw error;
    }
    const width = sample.rows[0]?.length ?? 0;
    if (width < 2) continue;
    const dataRows = sample.rows.filter((r) => !(r.length === 1 && r[0] === ""));
    // Rows must fit the header, allowing omitted trailing fields. A row of one field doesn't count as a fit.
    const fitting = dataRows.filter((r) => r.length === width || (r.length >= 2 && r.length < width)).length;
    const exact = dataRows.filter((r) => r.length === width).length;
    if (fitting / dataRows.length < 0.6 || (dataRows.length > 1 && fitting < 2)) {
      rejected ??= delimiter;
      continue;
    }
    const others = DELIMITERS.filter((o) => o !== delimiter);
    const cells = dataRows.flat();
    const whole = cells.filter((c) => /^-?\d+[.,]\d+$/.test(c) || !others.some((o) => c.includes(o))).length;
    scored.push({ delimiter, share: whole / Math.max(cells.length, 1), clean: sample.issues.length === 0, fit: exact / dataRows.length });
  }
  // A reading without quote errors wins. If every reading has them, keep the structure so the error gets reported.
  const usable = scored.some((s) => s.clean) ? scored.filter((s) => s.clean) : scored;
  if (usable.length === 0) {
    if (rejected === null) return { delimiter: ",", sure: true, oneColumn: true };
    return { delimiter: ",", sure: false, oneColumn: true, note: `read as one column; ${JSON.stringify(rejected)} splits some rows` };
  }
  const best = Math.max(...usable.map((s) => s.share));
  const top = usable.filter((s) => s.share === best);
  const chosen = top[0]!;
  if (top.length > 1) return { delimiter: chosen.delimiter, sure: false, oneColumn: false, note: `several delimiters fit; used ${JSON.stringify(chosen.delimiter)}` };
  if (chosen.fit < 0.9) return { delimiter: chosen.delimiter, sure: false, oneColumn: false, note: `many rows don't match the header; used ${JSON.stringify(chosen.delimiter)}` };
  return { delimiter: chosen.delimiter, sure: true, oneColumn: false };
}

function columnNames(header: readonly string[], width: number, report: Reporter): string[] {
  const names: string[] = [];
  const used = new Set<string>();
  for (let i = 0; i < width; i++) {
    const original = clean(header[i] ?? "").trim();
    let name = sanitizeName(original);
    if (original === "") {
      name = `Column ${i + 1}`;
      report.add("header", "approximate", { reason: i < header.length ? because("header-blank") : because("header-row-longer") });
    } else if (name === "") {
      name = `Column ${i + 1}`;
      report.add("header", "approximate", { reason: because("header-invisible"), preserved: original });
    } else if (name !== original) {
      report.add("header", "approximate", { reason: because("header-adjusted"), preserved: original });
    }
    if (used.has(name)) {
      let k = 2;
      while (used.has(withSuffix(name, k))) k++;
      report.add("header", "approximate", { reason: because("header-duplicate"), preserved: name });
      name = withSuffix(name, k);
    }
    used.add(name);
    names.push(name);
  }
  return names;
}

/** A column's property from its inferred type; shared with folders read as databases (folders.ts). */
export function propertyFor(id: string, name: string, inferred: ReturnType<typeof inferColumn>, optionId: (v: string) => string): Property {
  const base = { id, name, version: 0, deletedAt: null };
  switch (inferred.type) {
    case "number":
      return { ...base, type: "number", format: inferred.format ?? "plain" };
    case "select":
      return { ...base, type: "select", options: (inferred.options ?? []).map((value) => ({ id: optionId(value), name: clean(value) })) };
    case "date":
      return { ...base, type: "date" };
    case "checkbox":
      return { ...base, type: "checkbox" };
    case "url":
      return { ...base, type: "url" };
    default:
      return { ...base, type: "text" };
  }
}

export function readCsv(text: string, path: string): ParsedDatabase {
  const report = new Reporter(path);
  const detected: Detected = extension(path) === "tsv" ? { delimiter: "\t", sure: true, oneColumn: false } : detectDelimiter(text);
  const { delimiter, oneColumn } = detected;
  if (!detected.sure) report.add("delimiter", "approximate", { reason: because("delimiter-unsure", { note: detected.note ?? "" }) });
  else report.add("delimiter", "exact", oneColumn ? { reason: because("delimiter-one-column") } : {});
  const scanned = oneColumn ? scanOneColumn(text) : scanCsv(text, delimiter);
  for (const issue of scanned.issues) {
    report.add("csv-quote", "approximate", { reason: issue.kind === "unterminated-quote" ? because("quote-unterminated") : because("quote-trailing-text"), line: issue.row + 1 });
  }
  const header = scanned.rows[0] ?? [];
  const body = scanned.rows.slice(1);
  const bodyRaw = scanned.raw.slice(1);
  // A cell holding only `[[Name]]` is that name, in its raw text too, which the import reads again (decision 0152).
  body.forEach((row, r) =>
    row.forEach((cell, c) => {
      const name = bracketedCell(cell.trim());
      if (name === null) return reportInCell(cell, report, r + 2);
      row[c] = name;
      bodyRaw[r]![c] = name;
      report.add("csv-brackets", "approximate", { reason: because("cell-brackets"), line: r + 2, preserved: cell.trim() });
    }),
  );
  const width = body.reduce((max, r) => Math.max(max, r.length), header.length);
  if (width > LIMITS.csvColumns) throw new ReaderLimit(`more than ${LIMITS.csvColumns} columns`);
  if (width * body.length > LIMITS.csvCells) throw new ReaderLimit(`more than ${LIMITS.csvCells} cells after padding`);
  const names = columnNames(header, width, report);
  body.forEach((row, index) => {
    if (row.length === 1 && row[0] === "" && width > 1) report.add("row", "approximate", { reason: because("row-blank"), line: index + 2 });
    else if (row.length < width) report.add("row", "approximate", { reason: because("row-short"), line: index + 2 });
    else if (row.length > header.length) report.add("row", "approximate", { reason: because("row-long"), line: index + 2 });
    else report.add("row", "exact");
  });
  const trimmed = (cell: string | undefined) => clean(cell ?? "").trim();
  const inferred = names.map((name, c) => inferColumn(name, body.map((row) => trimmed(row[c]))));
  const optionId = (column: number) => (value: string) => idOf("opt", path, column, value);
  const columns: ImportColumn[] = inferred.map((inf, c) => {
    report.add(`column:${inf.type}`, inf.confidence === "certain" ? "exact" : "approximate", inf.confidence === "certain" ? {} : { reason: inf.note === undefined ? because("column-needs-confirmation") : because("column-uncertain", { note: inf.note }) });
    return {
      // Provisional: stable across previews and re-runs, and replaced with a fresh id when an import is committed.
      property: propertyFor(idOf("p", path, c), names[c]!, inf, optionId(c)),
      confidence: inf.confidence,
      candidates: inf.candidates,
      ...(inf.note ? { note: inf.note } : {}),
    };
  });
  let formulas = 0;
  const rows: ImportRow[] = body.map((row, r) => {
    const raw = Array.from({ length: width }, (_, c) => clean(bodyRaw[r]?.[c] ?? ""));
    const values = inferred.map((inf, c): JsonValue | null => {
      const cell = trimmed(row[c]);
      if (cell === "") return null;
      if (inf.type !== "number" && cell.length > 1 && /^[=+\-@]/.test(cell) && parseNumber(cell) === null) formulas++;
      return inf.type === "select" ? optionId(c)(cell) : inf.convert(cell);
    });
    return { id: idOf("row", path, r), raw, values };
  });
  if (formulas > 0) report.add("formula-text", "approximate", { reason: because("formula-text", { count: formulas }) });
  return { kind: "database", path, name: clean(stem(path)), columns, rows, report: report.toItems() };
}

/** One column: every line is a cell, with quotes still honored. */
function scanOneColumn(text: string): Scanned {
  return scanCsv(text, ""); // an empty delimiter never matches
}

import { inferColumn, propertyFor, ReaderLimit, sanitizeName, scanCsv, withSuffix } from "@workspace/import";
import { MAX_PROPERTY_NAME_UNITS, type Property } from "@workspace/schema";
import { cellProblem, MAX_TEXT } from "@workspace/schema/cells";

/**
 * A table a model wrote as CSV, read whole or refused (docs/design/chat-databases.md; decision 0158). Imports take a
 * damaged file as well as they can and report what they did. Here someone is asked to approve what is made, so a table
 * whose meaning isn't plain goes back to the model, saying what to mend and where.
 *
 * It uses the import's scanner and type finder, and checks every cell as storage does. It touches nothing.
 */

export const MAX_TABLE_ROWS = 200;
export const MAX_TABLE_COLUMNS = 20;
/** The longest CSV, in UTF-16 units. */
export const MAX_CSV = 100_000;
/** A row's title, as any page's. */
const MAX_ROW_TITLE = 1_000;

/** Why a table can't be used, in words that tell a model how to mend it. */
export class TableProblem extends Error {
  override name = "TableProblem";
}

export type TableColumn = {
  readonly name: string;
  readonly type: "text" | "number" | "date" | "checkbox" | "select" | "url";
  readonly format?: "plain" | "percent";
  /** A select's choices, by name. A row holds one of these names; ids are given when the database is made. */
  readonly options?: readonly string[];
};
export type Table = {
  /** The heading of the column whose values are the rows' titles. It isn't kept as a property. */
  readonly titleColumn: string;
  readonly columns: readonly TableColumn[];
  /** Each row's title and its values, one for each column in order; null for an empty one. */
  readonly rows: ReadonlyArray<{ readonly title: string; readonly values: ReadonlyArray<string | number | boolean | null> }>;
};

/** Columns that sort work into stages: a select even where too few rows repeat a value for the reader to see one. */
const STAGES = /^(status|stage|priority|type|category)$/i;
const MAX_STAGES = 7;
const MAX_STAGE_LENGTH = 50;

/** The property a column is stored as. */
export function propertyOf(id: string, column: TableColumn, optionId: (name: string) => string): Property {
  return propertyFor(id, column.name, { type: column.type, format: column.format ?? "plain", confidence: "certain", candidates: [], options: [...(column.options ?? [])], convert: (c) => c }, optionId);
}

/** The text without a code fence around it, and without blank lines before and after it. */
function bare(csv: string): string {
  const trimmed = csv.replace(/^\uFEFF/, "").trim();
  const opening = /^```[^\n`]*\n/.exec(trimmed)?.[0];
  if (opening === undefined) return trimmed;
  const inside = trimmed.slice(opening.length);
  // Its end may be missing. Spaces at either end belong to the first and last cells, which are trimmed anyway.
  const last = inside.lastIndexOf("\n") + 1;
  return (inside.slice(last).trim() === "```" ? inside.slice(0, last) : inside).trim();
}

/**
 * The text without the spaces around quoted values, which would otherwise be read as part of them:
 * `Ann, "12 Main St, Springfield"` is two values, not three. Only outside quotes, so no value is changed.
 */
function tidy(text: string): string {
  const out: string[] = [];
  const blank = (i: number) => text[i] === " " || text[i] === "\t";
  let i = 0;
  while (i < text.length) {
    let at = i;
    while (blank(at)) at++;
    if (text[at] === '"') {
      let end = at + 1;
      for (;;) {
        end = text.indexOf('"', end);
        if (end === -1) return out.join("") + text.slice(at);
        if (text[end + 1] !== '"') break;
        end += 2;
      }
      out.push(text.slice(at, ++end));
      i = end;
      while (blank(end)) end++;
      if (end === text.length || /[,\r\n]/.test(text[end]!)) i = end;
    }
    // The rest of the value, and what ends it.
    let next = i;
    while (next < text.length && !/[,\r\n]/.test(text[next]!)) next++;
    out.push(text.slice(i, next + 1));
    i = next + 1;
  }
  return out.join("");
}

const whichRow = (index: number) => (index === 0 ? "the first line, of column names," : `row ${index} after the column names`);

function scan(csv: string): string[][] {
  // Small models write a line break as the two characters \ and n, and go on doing so when told. With no real one in the
  // text there is nothing else for them to be: a table read wrongly for it has uneven rows, and is refused.
  const text = bare(/[\r\n]/.test(csv.trim()) ? csv : csv.replace(/(?:\\r)?\\n/g, "\n"));
  if (text === "") throw new TableProblem("the table is empty: write a first line of column names, then a line for each row");
  let scanned;
  try {
    scanned = scanCsv(tidy(text), ",");
  } catch (error) {
    if (error instanceof ReaderLimit) throw new TableProblem(`the table is too large: at most ${MAX_TABLE_ROWS} rows and ${MAX_TABLE_COLUMNS} columns`);
    throw error;
  }
  const issue = scanned.issues[0];
  if (issue !== undefined) {
    throw new TableProblem(
      issue.kind === "unterminated-quote"
        ? `a quoted value in ${whichRow(issue.row)} is never closed: put a quote at its end, and write a quote inside a value as two`
        : `${whichRow(issue.row)} has text after a closing quote: quote the whole value, and write a quote inside it as two`,
    );
  }
  const { rows } = scanned;
  const width = rows[0]!.length;
  if (width > MAX_TABLE_COLUMNS) throw new TableProblem(`the table has ${width} columns: at most ${MAX_TABLE_COLUMNS}`);
  if (rows.length - 1 > MAX_TABLE_ROWS) throw new TableProblem(`the table has ${rows.length - 1} rows: at most ${MAX_TABLE_ROWS} at once`);
  const uneven = rows.findIndex((r) => r.length !== width);
  // "... (97 more rows)" in place of the rows themselves, as small models write; in a table of one column, too.
  const stand = rows.findIndex((r, i) => i > 0 && r.slice(1).every((c) => c.trim() === "") && /^(?:\.{3}|…)|^\(?(?:and )?\d+ more rows?\b/i.test(r[0]!.trim()));
  if (stand !== -1) throw new TableProblem(`${whichRow(stand)} stands for rows that weren't written: write every row out. If there are too many, write fewer and tell the person how many`);
  if (uneven !== -1) {
    const blank = rows[uneven]!.every((c) => c.trim() === "");
    throw new TableProblem(
      blank ? `${whichRow(uneven)} is blank: leave out blank lines` : `${whichRow(uneven)} has ${rows[uneven]!.length} values, and there are ${width} columns: give every row one value for each column, and quote a value that has a comma`,
    );
  }
  if (width === 1 && /[;\t|]/.test(rows[0]![0]!)) throw new TableProblem("the table was read as one column: put commas between the values");
  return rows;
}

/** The columns' names, each a valid one and different: a blank one is numbered, a repeated one gets a number after it. */
function namesOf(header: readonly string[]): string[] {
  const used = new Set<string>();
  return header.map((cell, i) => {
    const base = sanitizeName(cell) || `Column ${i + 1}`;
    let name = base;
    for (let k = 2; used.has(name.toLowerCase()); k++) name = withSuffix(base, k);
    used.add(name.toLowerCase());
    return name;
  });
}

/** The type finder's doubt that these numbers are really versions or codes, by the column's name. */
const CODES = /^values under this name look like/;
const CODE_NAMES = /\b(?:phone|mobile|account|invoice|order|serial|student|employee|customer|part|model)\s+(?:number|no\.?)$/i;
/** 1.9 and 1.10 in one column: versions, or sections. As numbers, the second would be 1.1. */
function versions(cells: readonly string[]): boolean {
  const single = new Set(cells.filter((c) => /^\d+\.\d$/.test(c)).map((c) => c.split(".")[0]));
  return cells.some((c) => /^\d+\.\d+0$/.test(c) && single.has(c.split(".")[0]));
}

const NOBODY: ReadonlySet<string> = new Set();

/** A column's type and its values, each one that storage takes. */
function columnOf(name: string, cells: readonly string[]): { column: TableColumn; values: Array<string | number | boolean | null>; /** Text only because its numbers are codes, which don't name the rows. */ codes?: boolean } {
  const found = inferColumn(name, cells);
  // An import asks about these. Here nobody is asked, and as numbers version 1.10 would be 1.1, and a code 90210 "90,210".
  if (found.type === "number" && (CODES.test(found.note ?? "") || CODE_NAMES.test(name.trim()) || versions(cells))) return { column: { name, type: "text" }, values: cells.map((c) => (c === "" ? null : c)), codes: true };
  const type = found.type as TableColumn["type"];
  const options = type === "select" ? found.options! : null;
  const column: TableColumn = { name, type, ...(type === "number" ? { format: found.format as "plain" | "percent" } : {}), ...(options === null ? {} : { options }) };
  // A share of one, as the app stores and shows a percentage: 45% is 0.45, by the digits as written.
  const valueOf = (c: string) => (found.format === "percent" ? Number(`${c.slice(0, -1)}e-2`) : (found.convert(c) as string | number | boolean));
  const values = cells.map((c) => (c === "" ? null : valueOf(c)));
  if (type !== "text") {
    // A value that looks like a date to the reader and isn't one to storage, such as "2026-01-05 10:00": text, as written.
    const property = propertyOf(`p_${"0".repeat(22)}`, column, (option) => option);
    if (values.every((v) => cellProblem(property, v, NOBODY) === null)) return { column, values };
  }
  const texts = cells.map((c) => (c === "" ? null : c));
  const different = [...new Set(cells.filter((c) => c !== ""))];
  if (STAGES.test(name) && different.length > 0 && different.length <= MAX_STAGES && different.every((c) => c.length <= MAX_STAGE_LENGTH)) return { column: { name, type: "select", options: different }, values: texts };
  return { column: { name, type: "text" }, values: texts };
}

/**
 * The column that names the rows. The model is told to put it first, so words there are the names, though they repeat
 * enough to look like a select; unless its heading says it is a stage. Otherwise the first column of text, or the first.
 */
function titleAt(read: ReadonlyArray<{ column: TableColumn; codes?: boolean }>): number {
  const first = read[0]!.column;
  if (read[0]!.codes !== true && first.type === "text") return 0;
  if (first.type === "select" && !STAGES.test(first.name)) return 0;
  return Math.max(0, read.findIndex((r) => r.codes !== true && r.column.type === "text"));
}

/** Reads the whole table, or throws a TableProblem. */
export function readTable(csv: unknown): Table {
  if (typeof csv !== "string") throw new TableProblem("the table is CSV, as a string");
  if (csv.length > MAX_CSV) throw new TableProblem(`the table is too long: at most ${MAX_CSV} characters`);
  if (!csv.isWellFormed() || csv.includes("\0")) throw new TableProblem("the table has characters that can't be kept");
  const [header, ...body] = scan(csv);
  const long = header!.find((name) => name.trim().length > MAX_PROPERTY_NAME_UNITS);
  if (long !== undefined) throw new TableProblem(`a column's name has ${long.trim().length} characters: at most ${MAX_PROPERTY_NAME_UNITS}`);
  const names = namesOf(header!);
  const cells = body.map((row) => row.map((c) => c.trim()));
  cells.forEach((row, r) =>
    row.forEach((c, i) => {
      if (c.length > MAX_TEXT) throw new TableProblem(`${whichRow(r + 1)} has a value of ${c.length} characters under ${JSON.stringify(names[i])}: at most ${MAX_TEXT}`);
    }),
  );
  const read = names.map((name, i) => columnOf(name, cells.map((row) => row[i]!)));
  const at = titleAt(read);
  const titles = cells.map((row, r) => {
    // A title is one line.
    const title = row[at]!.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (title.length > MAX_ROW_TITLE) throw new TableProblem(`${whichRow(r + 1)} has a name of ${title.length} characters under ${JSON.stringify(names[at])}: at most ${MAX_ROW_TITLE}`);
    return title;
  });
  const others = read.filter((_, i) => i !== at);
  return { titleColumn: names[at]!, columns: others.map((o) => o.column), rows: titles.map((title, r) => ({ title, values: others.map((o) => o.values[r]!) })) };
}

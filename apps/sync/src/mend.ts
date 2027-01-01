import * as Y from "yjs";

/**
 * Evens out a table two people changed at the same moment (decision 0205). One adds a row while the other adds a column:
 * each change is right by itself, and together they leave the new row a cell short. Only the page service does this, and
 * in the same step as the change that made it so: one place mends each page, and nobody is sent the table uneven.
 *
 * Every row was as wide as the others before the change, so what it did to the rows its author had says what the rows they
 * hadn't seen are missing, and where. The other way round, a new row from someone who hadn't seen a column come or go is
 * read by which columns came and went last (`Columns`).
 *
 * Nothing written is ever taken out: where a column was deleted that has words in a row its author hadn't seen, the
 * column stays, empty in the other rows.
 */

/** The most cells one change may have added and taken out for it; past that, the change is refused as before. */
export const MAX_MENDED = 1_000;
/** How many of a table's deleted columns are remembered. */
const MAX_GONE = 50;

/** What a change did to a row that was there before, cell by cell. */
type Mark = "kept" | "gone" | "new";
type Row = { element: Y.XmlElement; cells: Y.XmlElement[]; /** Null for a row that came with the change. */ marks: Mark[] | null };
/** A table as a change leaves it, read before Yjs forgets what was deleted. */
export type Sketch = { table: Y.XmlElement; rows: Row[]; even: boolean };
/** When each of a table's columns came, 0 for those there since the page was opened, and where those deleted since were. */
export type Columns = { came: number[]; gone: { at: number; when: number }[] };

const isElement = (node: unknown, name: string): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === name;

/** The tables a change touched that were there before. One that holds anything but rows of cells is for the gate to refuse. */
export function sketchTables(tr: Y.Transaction): Sketch[] {
  const was = ({ client, clock }: Y.ID) => clock < (tr.beforeState.get(client) ?? 0);
  // Yjs lists neither what is in a new element as changed, nor what was deleted.
  const tables = new Set<Y.XmlElement>();
  for (const type of tr.changed.keys() as Iterable<unknown>) {
    const table: unknown = isElement(type, "tableRow") ? type.parent : type;
    if (isElement(table, "table")) tables.add(table);
  }
  const marksOf = (row: Y.XmlElement): Mark[] => {
    const marks: Mark[] = [];
    for (let item = row._start; item !== null; item = item.right) {
      if (!item.deleted) marks.push(was(item.id) ? "kept" : "new");
      else if (was(item.id) && item.content instanceof Y.ContentType && Y.isDeleted(tr.deleteSet, item.id)) marks.push("gone");
    }
    return marks;
  };
  const sketches: Sketch[] = [];
  for (const table of tables) {
    const elements = table.toArray();
    if (!elements.every((row) => isElement(row, "tableRow"))) continue;
    const rows = (elements as Y.XmlElement[]).map((element): Row => {
      const cells = element.toArray() as Y.XmlElement[];
      return { element, cells, marks: !was(element._item!.id) ? null : tr.changed.has(element as never) ? marksOf(element) : cells.map(() => "kept") };
    });
    if (!rows.every(({ cells }) => cells.every((cell) => isElement(cell, "tableCell")))) continue;
    const width = rows[0]?.cells.length ?? 0;
    sketches.push({ table, rows, even: width > 0 && rows.every(({ cells }) => cells.length === width) });
  }
  return sketches;
}

/** Only paragraphs, with nothing in them. A cell without one is wrong in itself, and not to be tidied away. */
const isBlank = (cell: Y.XmlElement): boolean =>
  cell.length > 0 && cell.toArray().every((p) => isElement(p, "paragraph") && p.toArray().every((text) => text instanceof Y.XmlText && text.length === 0));
const isHeader = (cell: Y.XmlElement): boolean => (cell.getAttribute("header") as unknown) === true;
const setHeader = (cell: Y.XmlElement, header: boolean): void => cell.setAttribute("header", header as unknown as string);

const newId = (): string => `b_${Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url")}`;

function emptyCell(header: boolean, align: string | undefined): Y.XmlElement {
  const cell = new Y.XmlElement("tableCell");
  setHeader(cell, header);
  if (align !== undefined) cell.setAttribute("align", align);
  const paragraph = new Y.XmlElement("paragraph");
  paragraph.setAttribute("id", newId());
  cell.insert(0, [paragraph]);
  return cell;
}

/**
 * A place across the table: a column, or where one was deleted (`gone`), which is a column again if words are still there.
 * `old`: which column it was before the change, unless it came with it. `when`: when it came or went, as in `Columns`.
 */
type Slot = { old: number | null; gone: boolean; when: number };

/** What the change did to most of the rows it widened or narrowed; that they're as they were, when it did so to none. */
function usualMarks(rows: readonly Row[]): Mark[] | null {
  const seen = new Map<string, { marks: Mark[]; count: number }>();
  for (const { marks } of rows) {
    if (marks === null || marks.every((mark) => mark === "kept")) continue;
    const found = seen.get(marks.join());
    if (found === undefined) seen.set(marks.join(), { marks, count: 1 });
    else found.count++;
  }
  return [...seen.values()].reduce<{ marks: Mark[]; count: number } | null>((best, next) => (best === null || next.count > best.count ? next : best), null)?.marks ?? rows.find(({ marks }) => marks !== null)?.marks ?? null;
}

function slotsOf(usual: Mark[] | null, rows: readonly Row[], known: Columns | undefined, now: number): Slot[] {
  // Without a row from before, there is only what the new ones have.
  const marks = usual ?? Array.from({ length: Math.max(0, ...rows.map(({ cells }) => cells.length)) }, (): Mark => "kept");
  const before = marks.filter((mark) => mark !== "new").length;
  const came = known?.came.length === before ? known.came : [];
  const earlier = known?.came.length === before ? [...known.gone] : [];
  const slots: Slot[] = [];
  let old = 0;
  const passed = (at: number) => {
    while (earlier.length > 0 && earlier[0]!.at <= at) slots.push({ old: null, gone: true, when: earlier.shift()!.when });
  };
  for (const mark of marks) {
    if (mark === "new") slots.push({ old: null, gone: false, when: now });
    else {
      passed(old);
      slots.push(mark === "gone" ? { old, gone: true, when: now } : { old, gone: false, when: came[old] ?? 0 });
      old++;
    }
  }
  passed(old);
  return slots;
}

/** A row's cells by slot, for a row the change's author made, or changed unlike the others. */
function looseCells(cells: readonly Y.XmlElement[], slots: Slot[]): (Y.XmlElement | null)[] {
  /** The `count` that came or went last, the one furthest to the right first. */
  const latest = (from: readonly Slot[], count: number) => (count <= 0 ? [] : [...from].reverse().sort((a, b) => b.when - a.when).slice(0, count));
  const columns = slots.filter((slot) => !slot.gone);
  const used = new Set(columns);
  // Too few: its author hadn't seen the columns that came last. Too many: nor those go that went last.
  // (Those the change itself brought are the last it would lack: it was made by someone who has them.)
  const there = columns.filter((slot) => slot.old !== null);
  const short = columns.length - cells.length;
  for (const slot of [...latest(there, short), ...latest(columns.filter((slot) => slot.old === null), short - there.length)]) used.delete(slot);
  for (const slot of latest(slots.filter((slot) => slot.gone && slot.old === null), -short)) used.add(slot);
  while (used.size < cells.length) {
    const slot: Slot = { old: null, gone: true, when: 0 };
    slots.push(slot);
    used.add(slot);
  }
  let next = 0;
  return slots.map((slot) => (used.has(slot) ? cells[next++]! : null));
}

/**
 * Evens out a table a change left uneven, inside a transaction, and says what its columns then are. `now`: the change's
 * number, for `Columns`. Null when it would take more than `most` cells put in or out, and then nothing is done.
 */
export function mendTable({ table, rows, even }: Sketch, known: Columns | undefined, now: number, most: number): { columns: Columns; cells: number } | null {
  // However it is done, it takes no less than this: a change that would need far more isn't looked at further.
  const widths = rows.map(({ cells }) => cells.length).sort((a, b) => a - b);
  const middle = widths[widths.length >> 1] ?? 0;
  if (widths.reduce((n, width) => n + Math.abs(width - middle), 0) > most) return null;
  const usual = usualMarks(rows);
  const same = rows.map(({ marks }) => marks !== null && marks.join() === usual!.join());
  const slots = slotsOf(usual, rows, known, now);
  const placed = even
    ? []
    : rows.map(({ cells, marks }, r): (Y.XmlElement | null)[] => {
        let next = 0;
        if (same[r]!) return slots.map((slot) => (slot.gone ? null : cells[next++]!));
        // Not seen by the change's author: its cells are where they were.
        if (marks?.every((mark) => mark === "kept")) return slots.map((slot) => (slot.old === null ? null : cells[slot.old]!));
        return looseCells(cells, slots);
      });
  const real = slots.map((slot, s) => !slot.gone || placed.some((cells) => cells[s] != null && !isBlank(cells[s]!)));
  // One person deleted some of the rows or columns, and the other the rest: a table has a cell at least.
  if (!even && !real.includes(true)) {
    slots.push({ old: null, gone: false, when: now });
    real.push(true);
  }
  const at = (slot: number) => real.slice(0, slot).filter(Boolean).length;
  const columns: Columns = {
    came: slots.flatMap((slot, s) => (real[s] ? [slot.gone ? now : slot.when] : [])),
    gone: slots.flatMap((slot, s) => (real[s] ? [] : [{ at: at(s), when: slot.when }])).slice(-MAX_GONE),
  };
  if (even) return { columns, cells: 0 };

  const isMissing = (cells: (Y.XmlElement | null)[], s: number) => real[s]! && cells[s] == null;
  const isExtra = (cells: (Y.XmlElement | null)[], s: number) => !real[s]! && cells[s] != null;
  const count = placed.reduce((n, cells) => n + slots.filter((_, s) => isMissing(cells, s) || isExtra(cells, s)).length, 0);
  if (count > most) return null;

  // As the rest of its column is, and its row: whether a header, and how aligned.
  const settled = slots.map((_, s) => {
    const cells = placed.flatMap((row, r) => (r > 0 && same[r]! && row[s] != null ? [row[s]!] : []));
    const [first] = cells;
    return first === undefined ? null : { header: cells.every((cell) => isHeader(cell) === isHeader(first)) ? isHeader(first) : null };
  });
  const aligned = slots.map((_, s) => placed.find((row) => row[s] != null)?.[s]!.getAttribute("align"));
  placed.forEach((cells, r) => {
    const mended = slots.some((_, s) => isMissing(cells, s) || isExtra(cells, s));
    if (!mended) return;
    const own = cells.filter((cell) => cell != null);
    const headerRow = r === 0 && own.length > 0 && own.every(isHeader);
    const { element } = rows[r]!;
    let place = own.length;
    for (let s = slots.length - 1; s >= 0; s--) {
      const cell = cells[s] ?? null;
      if (cell !== null) place--;
      if (isExtra(cells, s)) element.delete(place, 1);
      else if (isMissing(cells, s)) element.insert(place, [emptyCell(headerRow || settled[s]?.header === true, aligned[s])]);
      // A header column that moved over in the other rows moves in this one.
      else if (cell !== null && r > 0 && settled[s]?.header != null && settled[s]!.header !== isHeader(cell)) setHeader(cell, settled[s]!.header!);
    }
  });
  if (rows.length === 0) {
    const row = new Y.XmlElement("tableRow");
    row.insert(0, [emptyCell(false, undefined)]);
    table.insert(0, [row]);
  }
  return { columns, cells: Math.max(count, 1) };
}

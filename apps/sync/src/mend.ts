import * as Y from "yjs";

/**
 * Evens out a table two people changed at the same moment (decision 0205). One adds a row while the other adds a column:
 * each change is right by itself, and together they leave the new row a cell short. Only the page service does this, and
 * in the same step as the change that made it so: one place mends each page, and nobody is sent the table uneven.
 *
 * Every row was as wide as the others before the change, so what it did to the rows its author had says what the rows they
 * hadn't seen are missing, and where. The other way round, a new row from someone who hadn't seen a column come or go is
 * read as the table last was when it was that wide (`Columns`).
 *
 * Nothing written is ever taken out: where a column was deleted that has words in a row its author hadn't seen, the
 * column stays, empty in the other rows.
 *
 * What it costs follows from the cells the page has, and not from rows times columns: a change can delete thousands of
 * columns in a few bytes. So each row has a layout, which most share, and there is no grid of the two.
 */

/** The most cells one change may have added and taken out for it; past that, the change is refused as before. */
export const MAX_MENDED = 1_000;
/** How many of a table's deleted columns are remembered, the latest. */
export const MAX_GONE = 50;

/** What a change did to a row that was there before, cell by cell. */
type Mark = "kept" | "gone" | "new";
/** `marks`: null for a row that came with the change, and "kept" for one whose cells it left as they were. */
type Row = { element: Y.XmlElement; cells: Y.XmlElement[]; marks: Mark[] | "kept" | null };
/** A table as a change leaves it, read before Yjs forgets what was deleted. */
export type Sketch = { table: Y.XmlElement; rows: Row[]; even: boolean };
/** The number of the change a column came with, 0 if it was there when the page was opened, and of the one it went with. */
export type Column = { came: number; went: number | null };
/** A table's columns from left to right, with the latest of those deleted where they were. */
export type Columns = readonly Column[];
/** `old`: which column it was before the change, unless it came with it or had gone. */
type Slot = Column & { old: number | null };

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
  const marksOf = (row: Y.XmlElement): Mark[] | "kept" => {
    const marks: Mark[] = [];
    for (let item = row._start; item !== null; item = item.right) {
      if (!item.deleted) marks.push(was(item.id) ? "kept" : "new");
      else if (was(item.id) && Y.isDeleted(tr.deleteSet, item.id)) marks.push("gone");
    }
    return marks.every((mark) => mark === "kept") ? "kept" : marks;
  };
  const sketches: Sketch[] = [];
  for (const table of tables) {
    const elements = table.toArray();
    if (!elements.every((row) => isElement(row, "tableRow"))) continue;
    const rows = (elements as Y.XmlElement[]).map((element): Row => ({ element, cells: element.toArray() as Y.XmlElement[], marks: !was(element._item!.id) ? null : tr.changed.has(element as never) ? marksOf(element) : "kept" }));
    if (!rows.every(({ cells }) => cells.every((cell) => isElement(cell, "tableCell")))) continue;
    const width = rows[0]?.cells.length ?? 0;
    sketches.push({ table, rows, even: width > 0 && rows.every(({ cells }) => cells.length === width) });
  }
  return sketches;
}

/** Only paragraphs, with nothing in them. */
const isBlank = (cell: Y.XmlElement): boolean =>
  cell.toArray().every((p) => isElement(p, "paragraph") && p.toArray().every((text) => text instanceof Y.XmlText && text.length === 0));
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
 * What the change did to most of the rows it widened or narrowed, and which rows those are; those it left as they were,
 * when it did so to none. An editor can write the same new column differently in a row, such as one whose cells are alike.
 */
function usualRows(rows: readonly Row[]): { marks: Mark[] | "kept"; rows: Set<Row> } {
  const seen = new Map<string, { marks: Mark[] | "kept"; rows: Set<Row> }>();
  for (const row of rows) {
    if (!Array.isArray(row.marks)) continue;
    const key = row.marks.join();
    if (!seen.has(key)) seen.set(key, { marks: row.marks, rows: new Set() });
    seen.get(key)!.rows.add(row);
  }
  const [usual] = [...seen.values()].sort((a, b) => b.rows.size - a.rows.size);
  return usual ?? { marks: "kept", rows: new Set(rows.filter(({ marks }) => marks === "kept")) };
}

/** The columns as they were (`known`, where it is right about how many) with what the change did to them, as `now`. */
function slotsOf(marks: Mark[] | "kept", rows: readonly Row[], known: Columns | undefined, now: number): Slot[] {
  const there = known?.filter(({ went }) => went === null).length;
  const before = Array.isArray(marks)
    ? marks.filter((mark) => mark !== "new").length
    : // Without a row from before, there is only what the new ones have.
      (rows.find((row) => row.marks === "kept")?.cells.length ?? there ?? rows.reduce((most, { cells }) => Math.max(most, cells.length), 0));
  const from: Columns = there === before ? known! : Array.from({ length: before }, () => ({ came: 0, went: null }));
  const slots: Slot[] = [];
  let [next, old] = [0, 0];
  for (const mark of Array.isArray(marks) ? marks : Array.from({ length: before }, (): Mark => "kept")) {
    if (mark === "new") {
      slots.push({ came: now, went: null, old: null });
      continue;
    }
    while (from[next]!.went !== null) slots.push({ ...from[next++]!, old: null });
    slots.push({ came: from[next++]!.came, went: mark === "gone" ? now : null, old: old++ });
  }
  while (next < from.length) slots.push({ ...from[next++]!, old: null });
  return slots;
}

/** The slots without those deleted that are neither among the latest nor in `held`. */
function trimmed<T extends Column>(slots: readonly T[], held: (slot: T) => boolean = () => false): T[] {
  const gone = slots.filter((slot) => slot.went !== null && !held(slot));
  if (gone.length <= MAX_GONE) return [...slots];
  const drop = new Set(gone.sort((a, b) => b.went! - a.went!).slice(MAX_GONE));
  return slots.filter((slot) => !drop.has(slot));
}

/**
 * For a row the change's author made, or changed unlike the others: which slots its cells are in, by how many it has. The
 * columns are those the table had when it last was that wide, as its author saw it, with what the change itself did.
 */
function layoutsByWidth(widths: readonly number[], slots: Slot[], now: number): Map<number, number[]> {
  const found = new Map<number, number[]>();
  const had = ({ came, went }: Slot, time: number) => (came === now ? went === null : went !== now && came <= time && (went === null || went > time));
  const layout = (test: (slot: Slot) => boolean) => slots.flatMap((slot, s) => (test(slot) ? [s] : []));
  // How many columns came and went at each time, from the latest back.
  const events = new Map<number, number>();
  for (const { came, went } of slots) {
    if (went === now || came === now) continue;
    if (came > 0) events.set(came, (events.get(came) ?? 0) - 1);
    if (went !== null && went > 0) events.set(went, (events.get(went) ?? 0) + 1);
  }
  const wanted = new Set(widths);
  let time = now - 1;
  let count = layout((slot) => had(slot, time)).length;
  for (const [when, change] of [...[...events].sort(([a], [b]) => b - a), [0, 0] as const]) {
    if (wanted.delete(count)) found.set(count, layout((slot) => had(slot, time)));
    time = when - 1;
    count += change;
  }
  // Never that wide that is known of: without those that came last, or with those that went last, and then ones more.
  const live = slots.filter(({ went }) => went === null);
  const latest = (from: Slot[], when: (slot: Slot) => number, length: number) => from.reverse().sort((a, b) => when(b) - when(a)).slice(0, length);
  for (const width of [...wanted].sort((a, b) => a - b)) {
    const used = new Set(live);
    const theirs = live.filter(({ came }) => came !== now);
    const short = live.length - width;
    if (short > 0) for (const slot of [...latest(theirs, ({ came }) => came, short), ...latest(live.filter(({ came }) => came === now), () => 0, short - Math.min(short, theirs.length))]) used.delete(slot);
    else {
      for (const slot of latest(slots.filter(({ went }) => went !== null && went !== now), ({ went }) => went!, -short)) used.add(slot);
      while (used.size < width) {
        const slot: Slot = { came: 0, went: 0, old: null };
        slots.push(slot);
        used.add(slot);
      }
    }
    found.set(width, layout((slot) => used.has(slot)));
  }
  return found;
}

/**
 * Evens out a table a change left uneven, inside a transaction, and says what its columns then are. `now`: the change's
 * number, for `Columns`. Null when it would take more than `most` cells put in or out, and then nothing is done.
 */
export function mendTable({ table, rows, even }: Sketch, known: Columns | undefined, now: number, most: number): { columns: Columns; cells: number } | null {
  const remember = (slots: readonly Slot[]): Columns => trimmed(slots).map(({ came, went }) => ({ came, went }));
  if (rows.length === 0) {
    // One person deleted some of the rows, and the other the rest: a table has a cell at least.
    const row = new Y.XmlElement("tableRow");
    row.insert(0, [emptyCell(false, undefined)]);
    table.insert(0, [row]);
    return { columns: [{ came: now, went: null }], cells: 1 };
  }
  const usual = usualRows(rows);
  if (even) return { columns: remember(slotsOf(usual.marks, rows, known, now)), cells: 0 };
  // However it is done, it takes no less than this: a change that would need far more isn't looked at further.
  const widths = rows.map(({ cells }) => cells.length).sort((a, b) => a - b);
  const middle = widths[widths.length >> 1]!;
  if (widths.reduce((n, width) => n + Math.abs(width - middle), 0) > most) return null;
  // Those whose author hadn't seen the row: its cells are where they were. Each of them takes a cell for each mark.
  const unseen = Array.isArray(usual.marks) && rows.some(({ marks }) => marks === "kept");
  if (unseen && (usual.marks as Mark[]).filter((mark) => mark !== "kept").length > most) return null;

  const slots: Slot[] = trimmed(slotsOf(usual.marks, rows, known, now), ({ went, old }) => unseen && went === now && old !== null);
  const loose = rows.filter((row) => !usual.rows.has(row) && row.marks !== "kept");
  const byWidth = layoutsByWidth(loose.map(({ cells }) => cells.length), slots, now);
  const usualLayout = slots.flatMap(({ went }, s) => (went === null ? [s] : []));
  const keptLayout = slots.flatMap(({ old }, s) => (old === null ? [] : [s]));
  const layoutOf = (row: Row) => (usual.rows.has(row) ? usualLayout : row.marks === "kept" ? keptLayout : byWidth.get(row.cells.length)!);

  // A deleted column is one again if words are still there.
  const real = slots.map(({ went }) => went === null);
  for (const row of rows) {
    const layout = layoutOf(row);
    if (layout !== usualLayout) layout.forEach((s, c) => !real[s]! && !isBlank(row.cells[c]!) && (real[s] = true));
  }
  if (!real.includes(true)) {
    slots.push({ came: now, went: null, old: null });
    real.push(true);
  }

  /** What a layout lacks and has too many of, from the right, so that what is done first moves nothing that is next. */
  const edits = new Map<number[], { slot: number; place: number; add: boolean }[]>();
  let count = 0;
  for (const row of rows) {
    const layout = layoutOf(row);
    if (!edits.has(layout)) {
      const list: { slot: number; place: number; add: boolean }[] = [];
      let place = layout.length;
      for (let slot = slots.length - 1; slot >= 0; slot--) {
        const has = place > 0 && layout[place - 1] === slot;
        if (has) place--;
        if (has !== real[slot]) list.push({ slot, place, add: !has });
      }
      edits.set(layout, list);
    }
    count += edits.get(layout)!.length;
    if (count > most) return null;
  }

  // As the rest of its column is: whether a header, and how aligned.
  const headers: (boolean | null | undefined)[] = [];
  const aligned: (string | undefined)[] = [];
  rows.forEach((row, r) =>
    layoutOf(row).forEach((s, c) => {
      const cell = row.cells[c]!;
      aligned[s] ??= cell.getAttribute("align");
      if (r > 0 && usual.rows.has(row)) headers[s] = headers[s] === undefined || headers[s] === isHeader(cell) ? isHeader(cell) : null;
    }),
  );
  rows.forEach((row, r) => {
    const layout = layoutOf(row);
    const list = edits.get(layout)!;
    if (list.length === 0) return;
    const headerRow = r === 0 && row.cells.length > 0 && row.cells.every(isHeader);
    // A header column that moved over in the other rows moves in this one.
    if (r > 0) layout.forEach((s, c) => real[s]! && headers[s] != null && headers[s] !== isHeader(row.cells[c]!) && setHeader(row.cells[c]!, headers[s]));
    for (const { slot, place, add } of list) {
      if (add) row.element.insert(place, [emptyCell(headerRow || headers[slot] === true, aligned[slot])]);
      else row.element.delete(place, 1);
    }
  });
  return { columns: remember(slots.map((slot, s) => (real[s]! && slot.went !== null ? { ...slot, came: now, went: null } : slot))), cells: count };
}

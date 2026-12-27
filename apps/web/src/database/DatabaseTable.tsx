import { TITLE_REF, type Property } from "@workspace/schema";
import { isWritable } from "@workspace/schema/cells";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { DatabaseChoice, DatabaseData, DatabaseRow, DatabaseWrites } from "../rows/databases.ts";
import { CellEditor, CellValue, commitCell, isChosen } from "./Cell.tsx";
import { CellPicker } from "./CellPicker.tsx";
import type { Person } from "./cells.ts";
import { useComputed } from "./computed.ts";
import { columnsIn, DEFAULT_VIEWPORT, edgesOf, HEADER_HEIGHT, inOrder, moved, PHONE_TOTALS_HEIGHT, ROW_HEIGHT, scrollTo, scrollToSpan, TOTALS_HEIGHT, windowOf, type Cell } from "./grid.ts";
import { useNarrow } from "../workspace/narrow.ts";
import { NewProperty } from "./NewProperty.tsx";
import { keptOnName, PropertyMenu, WidthMenu, type TotalProps, type WidthProps } from "./PropertyMenu.tsx";
import { useColumnDrag } from "./columnDrag.ts";
import { TotalsLine } from "./TotalsLine.tsx";
import { givesNumbers, totalOf, totalsFor, type OnTotal, type Totals } from "./totals.ts";
import { bounded, cutOff, drawnWidth, FIT_ROWS, fitTitleWidth, fitWidth, MAX_WIDTH, textMeasure, WIDTH_STEP, type OnWidth, type Widths } from "./widths.ts";
import { swallowSecondClick } from "../ui/Menu.tsx";
import type { Closing } from "../ui/Popover.tsx";
import { Icon } from "../ui/Icon.tsx";

/** A cell by what it is, not where: its row and property, null for the name. Rows move as values change. */
type Place = { rowId: string; propertyId: string | null };
/** How long after a press ends its click may still come. */
const CLICK_MS = 100;

/** A total's padding, its cell's and its line. */
const TOTAL_SPACE = 18;
/** The headings, the totals, and a row's Open and ×. */
const BUTTONS = ".grid-header button, .grid-totals button, .title-cell button";

/** The width of the column holding the "add a property" button. */
const ADD_WIDTH = 48;

export type DatabaseTableProps = {
  data: DatabaseData;
  people: readonly Person[];
  /** Whether this person may change the database; a viewer sees it read-only. */
  editable: boolean;
  writes: DatabaseWrites;
  renameRow: (id: string, title: string) => Promise<void>;
  trashRow: (id: string) => Promise<void>;
  openRow: (id: string) => void;
  /** A write failed on the device itself (a closed database, say): the workspace shows it. */
  onError: (error: unknown) => void;
  /** The rows to show, in the view's order (M3 PR 4); the database's own, in its manual order, if not given. */
  rows?: readonly DatabaseRow[];
  /** Properties the view hides. */
  hidden?: readonly string[];
  /** Moves a row to `index` among the rows shown; given only when the view follows the manual order. */
  onReorder?: (rowId: string, index: number) => void;
  /** What the rows' order comes from: the view, its filters and its sorts. A change to it is always shown at once. */
  order?: string;
  /** Hides a property in this view. */
  onHide?: (propertyId: string) => void;
  /** The view's column widths (decision 0161), and what changes one: absent where they can't be changed. */
  widths?: Widths;
  onWidth?: OnWidth;
  /** The view's totals (decision 0172), and what changes one: absent where there is no view to hold them. */
  totals?: Totals;
  onTotal?: OnTotal;
  /** Whether a filter of the view applies. */
  filtered?: boolean;
  /** Opens a formula's editor (M3 PR 5b), from its settings or once it is made. */
  onEditFormula?: (propertyId: string) => void;
  /** The databases a new relation may link to; only this one if not given. */
  loadDatabases?: () => Promise<DatabaseChoice[]>;
};

const NO_TOTALS: Totals = {};

const rowTitle = (row: DatabaseRow) => (row.title.trim() === "" ? "Untitled" : row.title);

/**
 * A database as a table (M3 PR 3; docs/design/m3-databases.md, "The client"), its columns as wide as its view says (decision 0161). Only the rows and columns on screen are
 * drawn ("grid.ts"), with the title column frozen. A click opens a cell for editing (decision 0130). The arrow keys, Page
 * Up and Down, Home and End move between cells; Enter or typing edits one, Escape cancels, and Delete clears it. Every change is written on the device and queued for
 * the server, so the table works offline; what the server refuses goes to "couldn't save".
 */
export function DatabaseTable(props: DatabaseTableProps) {
  const { data, people, editable, writes, renameRow, trashRow, openRow, onError, rows: shown, order = "", hidden = [], onReorder, onHide, widths = {}, onWidth, totals = NO_TOTALS, onTotal, filtered = false } = props;
  const loadDatabases = props.loadDatabases ?? (async () => [{ id: data.id, title: data.title, propertyNames: [] }]);
  const grid = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [viewport, setViewport] = useState(DEFAULT_VIEWPORT);
  /** The selected cell, and where it was, for the arrows to go on from if its row goes. */
  const [selected, setSelected] = useState<(Place & { cell: Cell }) | null>(null);
  /** The cell open for typing. */
  const [opened, setOpened] = useState<(Place & { typed?: string }) | null>(null);
  /** A press on the table is under way: what it was on stays under it until its click has come. */
  const [pressing, setPressing] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  /** The "New property" panel is open. */
  const [adding, setAdding] = useState(false);
  /** A cell whose value is being chosen from a list, with what was typed to open it. */
  const [picking, setPicking] = useState<{ rowId: string; propertyId: string; typed?: string } | null>(null);
  const [deleted, setDeleted] = useState<Property | null>(null);
  /** A row just added, to make active once it arrives, wherever the view puts it. */
  const [added, setAdded] = useState<string | null>(null);
  /** What is typed between "New row" and the row arriving, kept for it, and whether Enter came after; null otherwise. */
  const early = useRef<{ typed: string; entered: boolean } | null>(null);
  /** A row being dragged by its handle, and where it would go. */
  const [drag, setDrag] = useState<{ id: string; index: number } | null>(null);

  const narrow = useNarrow();
  const all = data.properties.filter((p) => p.property.deletedAt === null).map((p) => p.property);
  const live = all.filter((p) => !hidden.includes(p.id));
  const computed = useComputed();
  const resize = useColumnDrag(grid, onWidth, (column) => column === TITLE_REF || live.some((p) => p.id === column));
  const wanted: Widths = resize.dragged === null ? widths : { ...widths, [resize.dragged.column]: resize.dragged.width };
  const widthOf = (column: string) => drawnWidth(column, wanted, viewport.width, narrow);
  /** What a column would be drawn at, if it were given this width. */
  const drawnAt = (column: string, width: number) => drawnWidth(column, { [column]: width }, viewport.width, narrow);
  const titleWidth = widthOf(TITLE_REF);
  const colWidths = live.map((p) => widthOf(p.id));
  const edges = edgesOf(colWidths);
  /** Where the properties' columns end, from where they start. */
  const across = edges.at(-1)!;
  const gone = data.properties.filter((p) => p.property.deletedAt !== null).map((p) => p.property);
  const source = shown ?? data.rows;
  const drawn = useRef<{ rows: readonly DatabaseRow[]; order: string }>({ rows: source, order });
  const holding = opened !== null || picking !== null || pressing;
  const rows = useMemo(() => (holding && drawn.current.order === order ? inOrder(drawn.current.rows, data.rows) : source), [holding, order, source, data.rows]);
  useLayoutEffect(() => {
    if (!holding || drawn.current.order !== order) drawn.current = { rows, order };
  }, [holding, order, rows]);
  const columns = live.length + 1;
  /** The line of totals, once a column shown has one, and the height it takes from the rows. */
  const totalled = onTotal !== undefined && ([TITLE_REF, ...live] as const).some((c) => totalOf(totals, c) !== null);
  const foot = !totalled ? 0 : narrow ? PHONE_TOTALS_HEIGHT : TOTALS_HEIGHT;
  const find = (at: Place | null): Cell | null => {
    if (at === null) return null;
    const row = rows.findIndex((r) => r.id === at.rowId);
    const column = at.propertyId === null ? 0 : live.findIndex((p) => p.id === at.propertyId) + 1;
    return row === -1 || (column === 0 && at.propertyId !== null) ? null : { row, column };
  };
  const active = find(selected);
  const editing = find(opened);
  const placeOf = (cell: Cell): Place | null => {
    const row = rows[cell.row];
    return row === undefined ? null : { rowId: row.id, propertyId: propertyAt(cell.column)?.id ?? null };
  };
  const propertyAt = (column: number): Property | undefined => (column === 0 ? undefined : live[column - 1]);
  const setActive = (cell: Cell | null) => {
    const at = cell === null ? null : placeOf(cell);
    setSelected(at === null ? null : { ...at, cell: cell! });
  };
  // What was open has gone: its row was deleted, or its property hidden. Closed as that is drawn, not after: a cell
  // pressed in between would close again (decision 0165).
  const lost = opened !== null && editing === null;
  useLayoutEffect(() => {
    if (lost) setOpened(null);
  }, [lost]);
  const pickedGone = picking !== null && (!rows.some((r) => r.id === picking.rowId) || !live.some((p) => p.id === picking.propertyId));
  useLayoutEffect(() => {
    if (pickedGone) setPicking(null);
  }, [pickedGone]);
  // Heard at the window, before a list hears it on the document and closes: that would let the rows go too soon.
  useEffect(() => {
    const press = (e: Event) => {
      if (e.target instanceof Element && grid.current?.contains(e.target) === true && e.target.closest(".handle, .col-edge") === null) setPressing(true);
    };
    window.addEventListener("pointerdown", press, true);
    return () => window.removeEventListener("pointerdown", press, true);
  }, []);
  useEffect(() => {
    if (!pressing) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setPressing(false), CLICK_MS);
    };
    // Its click, by way of a timer, so that what the click opens holds the rows next.
    const clicked = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setPressing(false), 0);
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("click", clicked);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("click", clicked);
    };
  }, [pressing]);

  useLayoutEffect(() => {
    const measure = () => {
      const el = grid.current;
      if (el === null) return;
      setViewport({ width: el.clientWidth || DEFAULT_VIEWPORT.width, height: el.clientHeight || DEFAULT_VIEWPORT.height });
    };
    measure();
    window.addEventListener("resize", measure);
    // The page's own list or a panel may open beside it, too.
    const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (grid.current !== null) sized?.observe(grid.current);
    return () => {
      window.removeEventListener("resize", measure);
      sized?.disconnect();
    };
  }, []);

  const shownRows = windowOf(scroll.top, viewport.height - HEADER_HEIGHT - foot, ROW_HEIGHT, rows.length);
  const inView = columnsIn(scroll.left, viewport.width - titleWidth, edges);
  // The open cell is drawn wherever the table has been scrolled to: undrawn, it would lose what is typed in it.
  const openColumn = editing === null || editing.column === 0 ? null : editing.column - 1;
  const shownCols = openColumn === null ? inView : { start: Math.min(inView.start, openColumn), end: Math.max(inView.end, openColumn + 1) };
  const drawnRows = rows.slice(shownRows.start, shownRows.end).map((row, i) => ({ row, r: shownRows.start + i }));
  if (editing !== null && (editing.row < shownRows.start || editing.row >= shownRows.end)) drawnRows.push({ row: rows[editing.row]!, r: editing.row });
  const width = titleWidth + across + (editable ? ADD_WIDTH : 0);

  const run = (work: () => Promise<unknown>) => void work().catch(onError);
  const focusGrid = () => grid.current?.focus();
  const showColumn = (index: number, left: number) => scrollToSpan(edges[index]!, edges[index + 1]!, left, viewport.width, titleWidth);
  const show = (cell: Cell) => {
    const el = grid.current;
    if (el === null) return;
    const top = scrollTo(cell.row, el.scrollTop, viewport.height, ROW_HEIGHT, HEADER_HEIGHT, foot);
    const left = cell.column === 0 ? el.scrollLeft : showColumn(cell.column - 1, el.scrollLeft);
    el.scrollTop = top;
    el.scrollLeft = left;
    setScroll({ top, left });
  };
  const activate = (cell: Cell) => {
    setActive(cell);
    show(cell);
  };
  const startEditing = (cell: Cell, typed?: string) => {
    const row = rows[cell.row];
    if (!editable || row === undefined) return;
    const property = propertyAt(cell.column);
    const seed = typed === undefined ? {} : { typed };
    if (property === undefined) return setOpened({ rowId: row.id, propertyId: null, ...seed });
    if (isChosen(property)) return setPicking({ rowId: row.id, propertyId: property.id, ...seed });
    if (!isWritable(property)) return;
    if (property.type === "checkbox") return run(() => writes.setCells(row.id, { [property.id]: row.cells[property.id] !== true }));
    setOpened({ rowId: row.id, propertyId: property.id, ...seed });
  };
  /**
   * A click on a cell selects it and opens it, unless it was on a control inside the cell (an open cell's field
   * included), or ended choosing some of its text. The second click of a double-click does nothing
   * more: a checkbox would go back, and anything else is open already.
   */
  const pick = (cell: Cell, e: ReactMouseEvent) => {
    // A value that can't be saved keeps its cell open, and the keyboard.
    const refused = grid.current?.querySelector<HTMLElement>('.cell-editor [aria-invalid="true"]');
    if (refused != null && !refused.contains(e.target as Node)) return refused.focus();
    setActive(cell);
    const checkbox = propertyAt(cell.column)?.type === "checkbox";
    if (checkbox ? e.detail > 1 : (e.target as Element).closest("button, a, input, [role=img]") !== null) return;
    const text = window.getSelection();
    if (text !== null && !text.isCollapsed && e.currentTarget.contains(text.anchorNode)) return;
    const property = propertyAt(cell.column);
    // The list may open over the cell: the second click of a double-click mustn't choose from it.
    if (editable && property !== undefined && isChosen(property) && e.detail === 1) swallowSecondClick();
    startEditing(cell);
  };
  const stepped = (column: string, direction: -1 | 1) => drawnAt(column, widthOf(column) + direction * WIDTH_STEP);
  const canStep = (column: string, direction: -1 | 1): boolean => stepped(column, direction) !== widthOf(column);
  const step = (column: string, direction: -1 | 1) => {
    if (canStep(column, direction)) onWidth?.(column, stepped(column, direction), false);
  };
  /** Fits a column to what it shows: the first rows of the view, and those on screen wherever it is scrolled to. */
  const fit = (column: string) => {
    const el = grid.current;
    if (el === null || onWidth === undefined || (narrow && column === TITLE_REF)) return;
    const measure = textMeasure();
    const fontOf = (from: Element | null) => getComputedStyle(from ?? el).font;
    const cell = el.querySelector('[role="gridcell"]');
    const some = [...rows.slice(0, FIT_ROWS), ...drawnRows.filter(({ r }) => r >= FIT_ROWS).map(({ row }) => row)];
    const property = live.find((p) => p.id === column);
    // Its total as well, which is often the longest thing in it.
    const total = el.querySelector(`[data-total="${CSS.escape(column)}"] .total:not(.none)`);
    const under = total === null ? 0 : bounded(column, Math.ceil(measure(total.textContent ?? "", fontOf(total))) + TOTAL_SPACE);
    if (property !== undefined) {
      const fonts = { cell: fontOf(cell), chip: fontOf(el.querySelector(".chip") ?? cell), heading: fontOf(el.querySelector(".grid-header")) };
      return onWidth(column, Math.max(fitWidth(property, some, people, computed, fonts, measure), under), true);
    }
    const name = el.querySelector<HTMLElement>(".row-title");
    const beside = name === null ? 0 : titleWidth - name.clientWidth;
    onWidth(TITLE_REF, Math.max(fitTitleWidth(some.map(rowTitle), beside, fontOf(name), measure), under), true);
  };
  const widthProps = (column: string): WidthProps => ({
    width: widthOf(column),
    canNarrow: canStep(column, -1),
    canWiden: canStep(column, 1),
    canReset: Object.hasOwn(widths, column),
    onStep: (direction) => step(column, direction),
    onFit: () => fit(column),
    onReset: () => onWidth?.(column, null, true),
  });
  /** Which columns line their values up on the right, as numbers do (decision 0173). */
  const right = useMemo(() => new Set(data.properties.flatMap(({ property: p }) => (givesNumbers(p, rows, computed) ? [p.id] : []))), [data.properties, rows, computed]);
  const totalProps = (column: Property | typeof TITLE_REF | undefined): TotalProps | undefined =>
    onTotal === undefined || column === undefined ? undefined : { kinds: totalsFor(column), kind: totalOf(totals, column), onChange: (kind) => onTotal(column === TITLE_REF ? column : column.id, kind) };
  /** A column's right edge, which a mouse drags. By keyboard and by touch, the column's menu does the same. */
  const edge = (column: string) => (onWidth === undefined ? null : <span className="col-edge" data-edge={column} aria-hidden="true" onMouseDown={(e) => e.preventDefault()} onPointerDown={(e) => resize.start(e, column, widthOf(column), drawnAt(column, MAX_WIDTH), () => fit(column))} />);
  const clear = (cell: Cell) => {
    const row = rows[cell.row];
    const property = propertyAt(cell.column);
    if (!editable || row === undefined || property === undefined || !isWritable(property) || (row.cells[property.id] === undefined && row.unconverted[property.id] === undefined)) return;
    run(() => writes.setCells(row.id, { [property.id]: null }));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    // A total's menu is drawn outside the table, but React sends its keys here too.
    if ((e.target as Element).closest('[role="menu"]') !== null) return;
    if (editing !== null) {
      // The table has the keyboard, though a cell is open: a press on its empty part took it.
      const field = e.target === grid.current ? grid.current?.querySelector<HTMLElement>(".cell input") : undefined;
      if (e.key === "Escape") setOpened(null);
      else field?.focus();
      return;
    }
    // An arrow on a total opens its menu.
    if (e.defaultPrevented) return;
    // A key on a button of the table's own is that button's (decision 0172), not the selected cell's. An arrow still goes
    // to the rows, and takes the keyboard with it.
    if ((e.target as Element).closest(BUTTONS) !== null) {
      if (e.altKey || moved({ row: 0, column: 0 }, e.key, 1, 1) === undefined) return;
      focusGrid();
    }
    if (early.current !== null && active === null && keepEarly(early.current, e)) return;
    if (e.altKey && e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      if (active !== null) step(propertyAt(active.column)?.id ?? TITLE_REF, e.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (e.altKey && active !== null && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      return reorder(active.row, active.row + (e.key === "ArrowUp" ? -1 : 1));
    }
    const at = active ?? selected?.cell ?? { row: 0, column: 0 };
    const next = moved(at, e.key, rows.length, columns, Math.max(1, Math.floor((viewport.height - HEADER_HEIGHT - foot) / ROW_HEIGHT) - 1));
    if (next !== undefined) {
      e.preventDefault();
      return activate(next);
    }
    if (active === null) return;
    if (e.key === "Enter" || e.key === "F2" || (e.key === " " && propertyAt(active.column)?.type === "checkbox")) {
      e.preventDefault();
      return startEditing(active);
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      return clear(active);
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && propertyAt(active.column)?.type !== "checkbox") {
      e.preventDefault();
      startEditing(active, e.key);
    }
  };
  // Before the browser handles another key: one between the row being drawn and it being active would go astray.
  useLayoutEffect(() => {
    if (added === null) return;
    const index = rows.findIndex((r) => r.id === added);
    if (index === -1) return;
    setAdded(null);
    const { typed, entered } = early.current ?? { typed: "", entered: false };
    early.current = null;
    // Someone who has gone to another cell meanwhile stays there, and the row still gets the name typed for it.
    const cell = { row: index, column: 0 };
    if (active === null) activate(cell);
    if (entered || (active !== null && typed !== "")) run(() => renameRow(added, typed));
    else if (typed !== "") startEditing(cell, typed);
    // `activate` reads the grid as it is now; the effect runs once the new row is in `rows`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, added]);
  const reorder = (from: number, to: number) => {
    const row = rows[from];
    if (onReorder === undefined || !editable || row === undefined || to < 0 || to >= rows.length || to === from) return;
    onReorder(row.id, to);
    // The row that moved stays selected, wherever it is drawn next.
    const cell = { row: to, column: active?.column ?? 0 };
    setSelected({ rowId: row.id, propertyId: propertyAt(cell.column)?.id ?? null, cell });
    show(cell);
  };
  /** Drags a row by its handle: the row goes where the pointer is let go, between the rows there. */
  const startDrag = (e: ReactPointerEvent<HTMLElement>, id: string, from: number) => {
    const el = grid.current;
    if (el === null || onReorder === undefined) return;
    e.preventDefault();
    const top = el.getBoundingClientRect().top;
    // Over the totals, or past them, is the last row in sight, not one behind them.
    const lowest = foot === 0 ? Number.POSITIVE_INFINITY : top + el.clientHeight - foot - 1;
    const at = (y: number) => Math.max(0, Math.min(rows.length - 1, Math.floor((Math.min(y, lowest) - top + el.scrollTop - HEADER_HEIGHT) / ROW_HEIGHT)));
    setDrag({ id, index: from });
    const move = (m: PointerEvent) => setDrag({ id, index: at(m.clientY) });
    const up = (u: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      const to = at(u.clientY);
      if (to !== from) onReorder(id, to);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  /** Ended by a key, the table gets the keyboard back; by a press elsewhere, it stays where that put it. */
  const stopEditing = (byKey: boolean) => {
    setOpened(null);
    if (byKey) focusGrid();
  };
  const closed = (how: Closing) => {
    if (how !== "outside") focusGrid();
  };
  const cellAt = (rowId: string, propertyId: string) => grid.current?.querySelector(`[data-cell="${CSS.escape(`${rowId} ${propertyId}`)}"]`) ?? null;
  const heading = (propertyId: string) => grid.current?.querySelector(`[data-heading="${CSS.escape(propertyId)}"]`) ?? null;
  const addRow = () => {
    // Keys go to the table at once, so typing names the new row rather than pressing the button again.
    focusGrid();
    // The new row arrives with the next read, where the view's order puts it; it is made active then. Until then no
    // row is, or what is typed would go into the one that was.
    setActive(null);
    early.current = { typed: "", entered: false };
    return run(async () => setAdded(await writes.addRow(data.id)));
  };
  const addProperty = () => {
    setMenu(null);
    setAdding(true);
  };
  const deleteProperty = (property: Property) =>
    run(async () => {
      await writes.editProperty(property.id, (p) => ({ ...p, deletedAt: new Date().toISOString() }));
      setMenu(null);
      setDeleted(property);
    });
  const restore = (property: Property) =>
    run(async () => {
      await writes.editProperty(property.id, (p) => ({ ...p, deletedAt: null }));
      setDeleted((d) => (d?.id === property.id ? null : d));
    });
  const open = menu === null ? undefined : live.find((p) => p.id === menu);
  const openIndex = open === undefined ? -1 : live.indexOf(open);
  const sizing = menu === null || onWidth === undefined ? undefined : menu === TITLE_REF ? (narrow ? undefined : "Name") : editable ? undefined : open?.name;
  // One just added may be far to the right: brought into view, for its menu to open under it.
  const openId = open?.id;
  useLayoutEffect(() => {
    const el = grid.current;
    if (openId === undefined || el === null) return;
    const left = showColumn(openIndex, el.scrollLeft);
    if (left === el.scrollLeft) return;
    el.scrollLeft = left;
    setScroll((s) => ({ ...s, left }));
    // As it opens only: scrolling away from it afterwards is allowed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId]);
  const pickedProperty = picking === null ? undefined : all.find((p) => p.id === picking.propertyId);
  const pickedRow = picking === null ? undefined : data.rows.find((r) => r.id === picking.rowId);

  return (
    <section className="database" aria-label="Database">
      <div
        ref={grid}
        className={resize.dragged === null ? "grid" : "grid resizing"}
        role="grid"
        aria-label="Rows"
        aria-rowcount={rows.length + (totalled ? 2 : 1)}
        aria-colcount={columns}
        aria-readonly={!editable}
        tabIndex={0}
        // What takes the keyboard is scrolled clear of the totals, too.
        style={foot === 0 ? undefined : { scrollPaddingBottom: foot }}
        onKeyDown={onKey}
        onMouseOver={(e) => {
          const over = (e.target as Element).closest<HTMLElement>(".cell");
          const whole = over === null ? null : cutOff(over);
          if (whole === null) over?.removeAttribute("title");
          else over!.title = whole;
        }}
        onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft })}
      >
        <div className="grid-inner" style={{ height: HEADER_HEIGHT + rows.length * ROW_HEIGHT + foot, width }}>
          <div className="grid-header" role="row" aria-rowindex={1} style={{ width, height: HEADER_HEIGHT }}>
            <div className="cell title-cell" data-heading={TITLE_REF} role="columnheader" aria-colindex={1} style={{ width: titleWidth }}>
              {/* On a phone the names' column keeps its width, so there is nothing to set. */}
              {onWidth === undefined || narrow ? (
                "Name"
              ) : (
                <button type="button" className="column-name" aria-haspopup="dialog" aria-expanded={menu === TITLE_REF} onClick={(e) => e.detail <= 1 && !keptOnName() && setMenu(menu === TITLE_REF ? null : TITLE_REF)}>
                  Name
                </button>
              )}
              {narrow ? null : edge(TITLE_REF)}
            </div>
            <div className="spacer" style={{ width: edges[shownCols.start] }} />
            {live.slice(shownCols.start, shownCols.end).map((p, i) => (
              <div key={p.id} className={right.has(p.id) ? "cell right" : "cell"} data-heading={p.id} role="columnheader" aria-colindex={shownCols.start + i + 2} style={{ width: colWidths[shownCols.start + i] }}>
                <button type="button" className="column-name" aria-haspopup="dialog" aria-expanded={menu === p.id} disabled={!editable && onWidth === undefined} onClick={(e) => e.detail <= 1 && !keptOnName() && setMenu(menu === p.id ? null : p.id)}>
                  {p.name}
                </button>
                {edge(p.id)}
              </div>
            ))}
            <div className="spacer" style={{ width: across - edges[shownCols.end]! }} />
            {editable ? (
              <div className="cell add-column" style={{ width: ADD_WIDTH }}>
                <button type="button" className="add" aria-label="Add a property" onClick={addProperty}>
                  <Icon name="plus" />
                </button>
              </div>
            ) : null}
          </div>
          {drawnRows.map(({ row, r }) => {
            const here = (column: number) => active !== null && active.row === r && active.column === column;
            const editingHere = (column: number) => editing !== null && editing.row === r && editing.column === column;
            return (
              <div
                key={row.id}
                className={drag?.id === row.id ? "grid-row dragging" : drag !== null && drag.index === r ? "grid-row drop-target" : "grid-row"}
                role="row"
                aria-rowindex={r + 2}
                style={{ top: HEADER_HEIGHT + r * ROW_HEIGHT, width, height: ROW_HEIGHT }}
              >
                <div
                  className={here(0) ? "cell title-cell active" : "cell title-cell"}
                  role="rowheader"
                  aria-colindex={1}
                  aria-selected={here(0)}
                  style={{ width: titleWidth }}
                  onClick={(e) => pick({ row: r, column: 0 }, e)}
                >
                  {editingHere(0) ? (
                    <TitleEditor
                      title={row.title}
                      typed={opened?.typed}
                      onDone={(title, byKey) => {
                        stopEditing(byKey);
                        if (title !== null) run(() => renameRow(row.id, title));
                      }}
                    />
                  ) : (
                    <>
                      {onReorder !== undefined && editable ? (
                        <span className="handle" role="img" aria-label={`Drag ${rowTitle(row)} to reorder`} onPointerDown={(e) => startDrag(e, row.id, r)}>
                          <Icon name="grip" />
                        </span>
                      ) : null}
                      <span className={row.title.trim() === "" ? "row-title hint" : "row-title"}>{rowTitle(row)}</span>
                    </>
                  )}
                  {/* The same button while the name is being typed, or the press that ends the typing would lose it. */}
                  {editingHere(0) && narrow ? null : (
                    <button key="open" type="button" className="link open" aria-label={`Open ${rowTitle(row)}`} onClick={() => openRow(row.id)}>
                      Open
                    </button>
                  )}
                  {/* On a phone the names' column is narrow, and Open and × at a finger's 44 px each would leave the name
                      a letter: × goes, and the row's own page, behind Open, has Move to trash. */}
                  {editable && !narrow ? (
                    // Out of sight while the name is typed, but in its place: Open mustn't move under a press.
                    <button key="trash" type="button" className="link" style={editingHere(0) ? { visibility: "hidden" } : undefined} aria-label={`Move ${rowTitle(row)} to the trash`} onClick={() => run(() => trashRow(row.id))}>
                      <Icon name="close" />
                    </button>
                  ) : null}
                </div>
                <div className="spacer" style={{ width: edges[shownCols.start] }} />
                {live.slice(shownCols.start, shownCols.end).map((p, j) => {
                  const column = shownCols.start + j + 1;
                  return (
                    <div
                      key={p.id}
                      className={`cell${right.has(p.id) ? " right" : ""}${editingHere(column) ? " editing" : ""}${here(column) ? " active" : ""}`}
                      role="gridcell"
                      aria-colindex={column + 1}
                      aria-selected={here(column)}
                      aria-label={`${p.name}, ${rowTitle(row)}`}
                      style={{ width: colWidths[column - 1] }}
                      data-cell={`${row.id} ${p.id}`}
                      onClick={(e) => pick({ row: r, column }, e)}
                    >
                      {editingHere(column) ? (
                        <CellEditor
                          property={p}
                          value={row.cells[p.id] ?? null}
                          people={people}
                          typed={opened?.typed}
                          onDone={(parsed, byKey) => {
                            stopEditing(byKey);
                            if (parsed !== null) run(() => commitCell(writes, row.id, p, parsed));
                          }}
                        />
                      ) : (
                        <CellValue property={p} value={row.cells[p.id] ?? null} kept={row.unconverted[p.id]} people={people} rowId={row.id} />
                      )}
                    </div>
                  );
                })}
                <div className="spacer" style={{ width: across - edges[shownCols.end]! }} />
              </div>
            );
          })}
          {onTotal === undefined || !totalled ? null : (
            <>
              {/* The rows are placed by where they are, so without this the line would stand under the header. */}
              <div style={{ height: rows.length * ROW_HEIGHT }} />
              <TotalsLine
                rows={rows}
                all={data.rows.length}
                filtered={filtered}
                totals={totals}
                onTotal={onTotal}
                properties={live}
                drawn={shownCols}
                right={right}
                computed={computed}
                titleWidth={titleWidth}
                widths={colWidths}
                edges={edges}
                width={width}
                height={foot}
              />
            </>
          )}
        </div>
      </div>
      {rows.length === 0 ? (
        data.rows.length === 0 ? (
          <p className="hint">No rows yet.{editable ? " Add one to start." : ""}</p>
        ) : (
          <p className="hint">No rows match this view's filters.</p>
        )
      ) : null}
      {editable ? (
        <button type="button" className="add-row" onClick={addRow}>
          + New row
        </button>
      ) : null}
      {adding ? (
        <NewProperty
          data={data}
          writes={writes}
          loadDatabases={loadDatabases}
          anchor={() => grid.current?.querySelector(".add-column") ?? grid.current}
          onAdded={(id, formula) => {
            setAdding(false);
            if (formula && props.onEditFormula !== undefined) return props.onEditFormula(id);
            setMenu(id);
          }}
          onClose={(how) => {
            setAdding(false);
            closed(how);
          }}
          onError={(e) => {
            setAdding(false);
            onError(e);
          }}
        />
      ) : null}
      {pickedProperty === undefined || pickedRow === undefined ? null : (
        <CellPicker
          key={`${pickedRow.id} ${pickedProperty.id}`}
          row={pickedRow}
          property={pickedProperty}
          people={people}
          writes={writes}
          typed={picking?.typed}
          anchor={() => cellAt(pickedRow.id, pickedProperty.id)}
          onError={onError}
          onClose={(how) => {
            setPicking(null);
            closed(how);
          }}
        />
      )}
      {sizing === undefined ? null : (
        <WidthMenu
          key={menu}
          name={sizing}
          width={widthProps(menu!)}
          total={totalProps(menu === TITLE_REF ? TITLE_REF : open)}
          anchor={() => heading(menu!)}
          onClose={(how) => {
            setMenu(null);
            closed(how);
          }}
        />
      )}
      {open === undefined || !editable ? null : (
        <PropertyMenu
          key={open.id}
          property={open}
          others={all.filter((p) => p.id !== open.id).map((p) => p.name)}
          canMoveLeft={openIndex > 0}
          canMoveRight={openIndex < live.length - 1}
          onEdit={(change) => run(() => writes.editProperty(open.id, change))}
          anchor={() => heading(open.id)}
          onMove={(d) => run(() => writes.swap(open.id, live[openIndex + d]!.id))}
          onDelete={() => deleteProperty(open)}
          {...(onWidth === undefined ? {} : { width: widthProps(open.id) })}
          {...(onTotal === undefined ? {} : { total: totalProps(open)! })}
          {...(props.onEditFormula === undefined
            ? {}
            : {
                onEditFormula: () => {
                  setMenu(null);
                  props.onEditFormula!(open.id);
                },
              })}
          {...(onHide === undefined
            ? {}
            : {
                onHide: () => {
                  onHide(open.id);
                  setMenu(null);
                  focusGrid();
                },
              })}
          onClose={(how) => {
            setMenu(null);
            closed(how);
          }}
        />
      )}
      {deleted === null ? null : (
        <p className="undo" role="status">
          Deleted “{deleted.name}”.{" "}
          <button type="button" className="link" onClick={() => restore(deleted)}>
            Undo
          </button>
        </p>
      )}
      {gone.length === 0 || !editable ? null : (
        <details className="deleted-properties">
          <summary>Deleted properties ({gone.length})</summary>
          <ul>
            {gone.map((p) => (
              <li key={p.id}>
                {p.name}{" "}
                <button type="button" className="link" aria-label={`Restore ${p.name}`} onClick={() => restore(p)}>
                  Restore
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Keeps a key typed for a row that hasn't arrived. False for one that isn't typing, which the table handles as usual. */
function keepEarly(early: { typed: string; entered: boolean }, e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (e.key === "Enter") early.entered ||= early.typed !== "";
  else if (early.entered) return e.key.length === 1 || e.key === "Backspace";
  else if (e.key === "Backspace") early.typed = [...early.typed].slice(0, -1).join("");
  else if (e.key.length === 1) early.typed += e.key;
  else return false;
  e.preventDefault();
  return true;
}

/** Edits a row's title in place: Enter or leaving saves, Escape cancels. Gives null when there is nothing to write. */
function TitleEditor({ title, typed, onDone }: { title: string; typed: string | undefined; onDone: (title: string | null, byKey: boolean) => void }) {
  // As it was when opened: one renamed elsewhere since isn't named back by leaving this.
  const [before] = useState(title);
  const [text, setText] = useState(typed ?? title);
  const done = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = field.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const finish = (value: string | null, byKey: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(value === before ? null : value, byKey);
  };
  return (
    <input
      ref={field}
      aria-label="Row title"
      value={text}
      maxLength={2000}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") finish(text, true);
        if (e.key === "Escape") finish(null, true);
      }}
      onBlur={() => finish(text, false)}
    />
  );
}

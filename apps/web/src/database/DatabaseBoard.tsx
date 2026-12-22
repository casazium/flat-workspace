import type { Property } from "@workspace/schema";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { DatabaseRow } from "../rows/databases.ts";
import { isWritable } from "@workspace/schema/cells";
import { CellValue } from "./Cell.tsx";
import { useComputed } from "./computed.ts";
import { optionTint } from "./tints.ts";
import type { Person } from "./cells.ts";
import type { BoardColumn } from "./views.ts";

/** Cards a column shows at first, and how many more each "Show more" adds, so a large database stays quick to draw. */
export const CARDS_PER_PAGE = 50;
/** How far the pointer moves before a press on a card becomes a drag rather than a click. */
export const DRAG_THRESHOLD = 5;
/**
 * How long a finger rests on a card before it lifts, in ms. On a touch screen a card can't claim every touch, or a
 * board full of cards couldn't be scrolled: a finger that moves sooner scrolls, one that rests picks the card up.
 */
export const LONG_PRESS = 250;

export type DatabaseBoardProps = {
  columns: readonly BoardColumn[];
  /** The select the board groups by. */
  property: Property;
  /** Properties shown on cards, besides the one the board groups by. */
  shown: readonly Property[];
  people: readonly Person[];
  editable: boolean;
  /** Whether cards can be put in order by hand: only when the view has no sorts. */
  canReorder: boolean;
  /** A card moved to `index` in the column of `optionId` (null: No value). */
  onMove: (rowId: string, optionId: string | null, index: number) => void;
  /** A new card in the column of `optionId`; returns its id. */
  onAdd: (optionId: string | null) => Promise<string>;
  renameRow: (id: string, title: string) => Promise<void>;
  openRow: (id: string) => void;
  onError: (error: unknown) => void;
  /** Opens the options of the select it groups by, for those who may change them. */
  onEditOptions?: () => void;
};

const rowTitle = (row: DatabaseRow) => (row.title.trim() === "" ? "Untitled" : row.title);
const columnKey = (optionId: string | null) => optionId ?? "";

/**
 * A database as a board (M3 PR 4; docs/design/m3-databases.md, "Board view"): a column per option of a select, with
 * "No value" first. Dragging a card to another column sets its value; within a column it sets the manual order, when
 * the view has no sorts. The keyboard does the same: arrows move between cards, Alt with an arrow moves the card, Enter
 * opens it.
 */
export function DatabaseBoard({ columns, property, shown, people, editable, canReorder, onMove, onAdd, renameRow, openRow, onError, onEditOptions }: DatabaseBoardProps) {
  const computed = useComputed();
  const id = useId();
  /** The properties a card shows: those it has a value for, worked-out ones included. */
  const valuesOf = (row: DatabaseRow) =>
    shown.filter((p) => {
      if (p.id === property.id) return false;
      if (isWritable(p)) return row.cells[p.id] !== undefined;
      if (computed === null) return false;
      return p.type === "relation" ? computed.links(row.id, p.id).length > 0 : computed.text(row.id, p) !== "";
    });
  const board = useRef<HTMLDivElement>(null);
  const [limits, setLimits] = useState<Record<string, number>>({});
  /** A card to focus once it is drawn in this column: one that moved, or the next one the arrows go to. */
  const [focus, setFocus] = useState<{ id: string; column: string | null } | null>(null);
  const [naming, setNaming] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; column: string | null; index: number } | null>(null);
  const [said, setSaid] = useState("");

  const limit = (c: BoardColumn) => limits[columnKey(c.optionId)] ?? CARDS_PER_PAGE;
  const run = (work: () => Promise<unknown>) => void work().catch(onError);
  const at = (rowId: string) => {
    for (const [c, column] of columns.entries()) {
      const r = column.rows.findIndex((row) => row.id === rowId);
      if (r !== -1) return { c, r };
    }
    return undefined;
  };

  // Keeps focus on a card that moved, or one just named, once it is drawn where it now is: a move is written first,
  // and the card reaches its new column with the next read.
  useEffect(() => {
    if (focus === null) return;
    const el = board.current?.querySelector<HTMLElement>(`[data-column="${CSS.escape(columnKey(focus.column))}"] [data-row="${CSS.escape(focus.id)}"]`);
    if (el === null || el === undefined) return;
    el.focus();
    setFocus(null);
  }, [focus, columns]);

  const move = (rowId: string, c: number, index: number) => {
    const column = columns[c];
    const row = at(rowId);
    if (column === undefined || row === undefined) return;
    const same = row.c === c;
    if (same && (!canReorder || index === row.r)) return;
    onMove(rowId, column.optionId, index);
    setFocus({ id: rowId, column: column.optionId });
    const title = rowTitle(columns[row.c]!.rows[row.r]!);
    setSaid(same ? `Moved “${title}” to place ${index + 1} in ${column.name}.` : `Moved “${title}” to ${column.name}.`);
  };

  const onCardKey = (e: KeyboardEvent<HTMLElement>, row: DatabaseRow) => {
    const here = at(row.id);
    if (here === undefined) return;
    const { c, r } = here;
    const focusAt = (c2: number, r2: number) => {
      const column = columns[c2];
      const target = column?.rows[Math.max(0, Math.min(r2, Math.min(column.rows.length, limit(column)) - 1))];
      if (target !== undefined) setFocus({ id: target.id, column: column!.optionId });
    };
    if (e.key === "Enter") {
      e.preventDefault();
      return openRow(row.id);
    }
    if (e.altKey && editable) {
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const c2 = c + (e.key === "ArrowLeft" ? -1 : 1);
        if (c2 >= 0 && c2 < columns.length) move(row.id, c2, columns[c2]!.rows.length);
        return;
      }
      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
        e.preventDefault();
        const r2 = r + (e.key === "ArrowUp" ? -1 : 1);
        if (r2 >= 0 && r2 < columns[c]!.rows.length) move(row.id, c, r2);
        return;
      }
    }
    const step = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
    if (step === undefined || e.altKey) return;
    e.preventDefault();
    focusAt(Math.max(0, Math.min(columns.length - 1, c + step[0]!)), r + step[1]!);
  };

  /** The column and place under the pointer: between the cards there, by their middles. */
  const dropAt = (x: number, y: number, dragged: string) => {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-column]");
    if (el === null || el === undefined) return undefined;
    const c = columns.findIndex((column) => columnKey(column.optionId) === el.dataset["column"]);
    if (c === -1) return undefined;
    const cards = [...el.querySelectorAll<HTMLElement>("[data-row]")].filter((card) => card.dataset["row"] !== dragged);
    const index = cards.findIndex((card) => {
      const box = card.getBoundingClientRect();
      return y < box.top + box.height / 2;
    });
    return { c, index: index === -1 ? cards.length : index };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>, row: DatabaseRow) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input") !== null) return;
    const start = { x: e.clientX, y: e.clientY };
    const touch = e.pointerType === "touch";
    // A press that moves past the threshold is a drag, not a click, even for a viewer, who can't drop it anywhere.
    let dragging = false;
    // A mouse or pen holds the card at once; a finger only after LONG_PRESS, and then the page stops scrolling.
    let held = !touch;
    let target: { c: number; index: number } | undefined;
    const timer = touch
      ? setTimeout(() => {
          held = true;
          if (!editable) return;
          dragging = true;
          setDrag({ id: row.id, column: null, index: -1 });
        }, LONG_PRESS)
      : undefined;
    const finish = () => {
      clearTimeout(timer);
      window.removeEventListener("pointermove", moveTo);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("touchmove", hold);
      setDrag(null);
    };
    const moveTo = (m: PointerEvent) => {
      const far = Math.hypot(m.clientX - start.x, m.clientY - start.y) >= DRAG_THRESHOLD;
      // A finger that moves before the card lifts is scrolling the board.
      if (!held) return far ? finish() : undefined;
      if (!dragging && !far) return;
      dragging = true;
      if (!editable) return;
      target = dropAt(m.clientX, m.clientY, row.id);
      setDrag(target === undefined ? { id: row.id, column: null, index: -1 } : { id: row.id, column: columns[target.c]!.optionId, index: target.index });
    };
    const hold = (t: TouchEvent) => {
      if (held && editable) t.preventDefault();
    };
    const up = () => {
      finish();
      if (!dragging) return openRow(row.id);
      if (target !== undefined) move(row.id, target.c, target.index);
    };
    window.addEventListener("pointermove", moveTo);
    window.addEventListener("pointerup", up);
    // The browser takes the pointer when it scrolls; nothing moves or opens then.
    window.addEventListener("pointercancel", finish);
    if (touch) window.addEventListener("touchmove", hold, { passive: false });
  };

  return (
    <section className="board" aria-label="Board" ref={board}>
      <div className="board-columns">
        {columns.map((column, c) => {
          const rows = column.rows.slice(0, limit(column));
          const target = drag !== null && drag.index !== -1 && drag.column === column.optionId;
          return (
            <div key={columnKey(column.optionId)} className={target ? "board-column drop-target" : "board-column"} role="group" aria-label={`${column.name}, ${column.rows.length} ${column.rows.length === 1 ? "card" : "cards"}`} data-column={columnKey(column.optionId)}>
              <h3 className={column.optionId === null ? "hint" : undefined}>
                {column.optionId === null ? (
                  column.name
                ) : (
                  <span className="chip" data-tint={"options" in property ? optionTint(property.options, column.optionId) : undefined}>
                    {column.name}
                  </span>
                )}{" "}
                <span className="count">{column.rows.length}</span>
              </h3>
              <ul className="cards">
                {rows.map((row, r) => {
                  const values = valuesOf(row);
                  return (
                  <li key={row.id} className={target && drag.index === r ? "drop-before" : undefined}>
                    {naming === row.id ? (
                      <CardTitle
                        title={row.title}
                        onDone={(title) => {
                          setNaming(null);
                          setFocus({ id: row.id, column: column.optionId });
                          if (title !== null && title !== row.title) run(() => renameRow(row.id, title));
                        }}
                      />
                    ) : (
                      <div
                        className={drag?.id === row.id ? "card dragging" : "card"}
                        tabIndex={0}
                        data-row={row.id}
                        aria-label={rowTitle(row)}
                        aria-describedby={values.length === 0 ? undefined : `${id}-${row.id}`}
                        aria-roledescription="card"
                        onKeyDown={(e) => onCardKey(e, row)}
                        onPointerDown={(e) => onPointerDown(e, row)}
                      >
                        <span className={row.title.trim() === "" ? "card-title hint" : "card-title"}>{rowTitle(row)}</span>
                        {values.length === 0 ? null : (
                          <dl className="card-values" id={`${id}-${row.id}`}>
                            {values.map((p) => (
                              <div key={p.id} className="card-value">
                                <dt>{p.name}</dt>
                                <dd>
                                  <CellValue property={p} value={row.cells[p.id]} kept={row.unconverted[p.id]} people={people} rowId={row.id} />
                                </dd>
                              </div>
                            ))}
                          </dl>
                        )}
                      </div>
                    )}
                  </li>
                  );
                })}
                {target && drag.index >= rows.length ? <li className="drop-before" aria-hidden="true" /> : null}
              </ul>
              {column.rows.length > rows.length ? (
                <button type="button" className="link" onClick={() => setLimits((l) => ({ ...l, [columnKey(column.optionId)]: limit(column) + CARDS_PER_PAGE }))}>
                  Show more ({column.rows.length - rows.length})
                </button>
              ) : null}
              {editable ? (
                <button
                  type="button"
                  className="link add-card"
                  aria-label={`New card in ${column.name}`}
                  onClick={() =>
                    run(async () => {
                      const id = await onAdd(column.optionId);
                      setNaming(id);
                    })
                  }
                >
                  + New
                </button>
              ) : null}
              {c === 0 && columns.length === 1 ? <p className="hint">This select has no options yet. Each one you add becomes a column.</p> : null}
            </div>
          );
        })}
        {onEditOptions === undefined ? null : (
          <button type="button" className="link edit-options" aria-haspopup="dialog" onClick={(e) => e.detail <= 1 && onEditOptions()}>
            Edit options
          </button>
        )}
      </div>
      <div className="visually-hidden" aria-live="polite">
        {said}
      </div>
    </section>
  );
}

/** Names a card in place: Enter or leaving saves, Escape keeps it as it is (null). */
function CardTitle({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
  const [text, setText] = useState(title);
  const done = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => field.current?.focus(), []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      ref={field}
      className="card-title-editor"
      aria-label="Card title"
      value={text}
      maxLength={2000}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(text);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={() => finish(text)}
    />
  );
}

import type { Property } from "@workspace/schema";
import { isWritable } from "@workspace/schema/cells";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { freeName, type DatabaseData, type DatabaseRow, type DatabaseWrites } from "../rows/databases.ts";
import { CellEditor, CellValue, commitCell } from "./Cell.tsx";
import type { Person } from "./cells.ts";
import { COLUMN_WIDTH, DEFAULT_VIEWPORT, HEADER_HEIGHT, moved, ROW_HEIGHT, scrollTo, TITLE_WIDTH, windowOf, type Cell } from "./grid.ts";
import { PropertyMenu } from "./PropertyMenu.tsx";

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
};

const rowTitle = (row: DatabaseRow) => (row.title.trim() === "" ? "Untitled" : row.title);

/**
 * A database as a table (M3 PR 3; docs/design/m3-databases.md, "The client"). Only the rows and columns on screen are
 * drawn ("grid.ts"), with the title column frozen. The arrow keys, Page Up and Down, Home and End move between cells;
 * Enter or typing edits one, Escape cancels, and Delete clears it. Every change is written on the device and queued for
 * the server, so the table works offline; what the server refuses goes to "couldn't save".
 */
export function DatabaseTable({ data, people, editable, writes, renameRow, trashRow, openRow, onError }: DatabaseTableProps) {
  const grid = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, left: 0 });
  const [viewport, setViewport] = useState(DEFAULT_VIEWPORT);
  const [active, setActive] = useState<Cell | null>(null);
  const [editing, setEditing] = useState<(Cell & { typed?: string }) | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const [deleted, setDeleted] = useState<Property | null>(null);

  const live = data.properties.filter((p) => p.property.deletedAt === null).map((p) => p.property);
  const gone = data.properties.filter((p) => p.property.deletedAt !== null).map((p) => p.property);
  const rows = data.rows;
  const columns = live.length + 1;

  useLayoutEffect(() => {
    const measure = () => {
      const el = grid.current;
      if (el === null) return;
      setViewport({ width: el.clientWidth || DEFAULT_VIEWPORT.width, height: el.clientHeight || DEFAULT_VIEWPORT.height });
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  const shownRows = windowOf(scroll.top, viewport.height - HEADER_HEIGHT, ROW_HEIGHT, rows.length);
  const shownCols = windowOf(scroll.left, viewport.width - TITLE_WIDTH, COLUMN_WIDTH, live.length);
  const width = TITLE_WIDTH + live.length * COLUMN_WIDTH + (editable ? ADD_WIDTH : 0);

  const run = (work: () => Promise<unknown>) => void work().catch(onError);
  const focusGrid = () => grid.current?.focus();
  const show = (cell: Cell) => {
    const el = grid.current;
    if (el === null) return;
    const top = scrollTo(cell.row, el.scrollTop, viewport.height, ROW_HEIGHT, HEADER_HEIGHT);
    const left = cell.column === 0 ? el.scrollLeft : scrollTo(cell.column - 1, el.scrollLeft, viewport.width, COLUMN_WIDTH, TITLE_WIDTH);
    el.scrollTop = top;
    el.scrollLeft = left;
    setScroll({ top, left });
  };
  const activate = (cell: Cell) => {
    setActive(cell);
    show(cell);
  };
  const propertyAt = (column: number): Property | undefined => (column === 0 ? undefined : live[column - 1]);
  const startEditing = (cell: Cell, typed?: string) => {
    const row = rows[cell.row];
    if (!editable || row === undefined) return;
    const property = propertyAt(cell.column);
    if (property === undefined) return setEditing({ ...cell, ...(typed === undefined ? {} : { typed }) });
    if (!isWritable(property)) return;
    if (property.type === "checkbox") return run(() => writes.setCells(row.id, { [property.id]: row.cells[property.id] !== true }));
    setEditing({ ...cell, ...(typed === undefined ? {} : { typed }) });
  };
  const clear = (cell: Cell) => {
    const row = rows[cell.row];
    const property = propertyAt(cell.column);
    if (!editable || row === undefined || property === undefined || !isWritable(property) || row.cells[property.id] === undefined) return;
    run(() => writes.setCells(row.id, { [property.id]: null }));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (editing !== null) return;
    const at = active ?? { row: 0, column: 0 };
    const next = moved(at, e.key, rows.length, columns, Math.max(1, Math.floor((viewport.height - HEADER_HEIGHT) / ROW_HEIGHT) - 1));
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
  const stopEditing = () => {
    setEditing(null);
    focusGrid();
  };
  const addRow = () => {
    // Keys go to the table at once, so typing names the new row rather than pressing the button again.
    focusGrid();
    return run(async () => {
      await writes.addRow(data.id);
      // The new row arrives with the next read; it is last, so the table shows the end, where it will be.
      const cell = { row: rows.length, column: 0 };
      setActive(cell);
      const el = grid.current;
      if (el !== null) {
        el.scrollTop = Math.max(0, HEADER_HEIGHT + (rows.length + 1) * ROW_HEIGHT - viewport.height);
        setScroll((s) => ({ ...s, top: el.scrollTop }));
      }
    });
  };
  const addProperty = () =>
    run(async () => {
      const id = await writes.addProperty(
        data.id,
        freeName(live.map((p) => p.name)),
        "text",
      );
      setMenu(id);
    });
  const deleteProperty = (property: Property) =>
    run(async () => {
      await writes.setProperty({ ...property, deletedAt: new Date().toISOString(), version: property.version + 1 });
      setMenu(null);
      setDeleted(property);
    });
  const restore = (property: Property) =>
    run(async () => {
      await writes.setProperty({ ...property, deletedAt: null, version: property.version + 1 });
      setDeleted((d) => (d?.id === property.id ? null : d));
    });
  const open = menu === null ? undefined : live.find((p) => p.id === menu);
  const openIndex = open === undefined ? -1 : live.indexOf(open);

  return (
    <section className="database" aria-label="Database">
      <div
        ref={grid}
        className="grid"
        role="grid"
        aria-label="Rows"
        aria-rowcount={rows.length + 1}
        aria-colcount={columns}
        aria-readonly={!editable}
        tabIndex={0}
        onKeyDown={onKey}
        onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, left: e.currentTarget.scrollLeft })}
      >
        <div className="grid-inner" style={{ height: HEADER_HEIGHT + rows.length * ROW_HEIGHT, width }}>
          <div className="grid-header" role="row" aria-rowindex={1} style={{ width, height: HEADER_HEIGHT }}>
            <div className="cell title-cell" role="columnheader" aria-colindex={1} style={{ width: TITLE_WIDTH }}>
              Name
            </div>
            <div className="spacer" style={{ width: shownCols.start * COLUMN_WIDTH }} />
            {live.slice(shownCols.start, shownCols.end).map((p, i) => (
              <div key={p.id} className="cell" role="columnheader" aria-colindex={shownCols.start + i + 2} style={{ width: COLUMN_WIDTH }}>
                <button type="button" className="column-name" aria-haspopup="dialog" aria-expanded={menu === p.id} disabled={!editable} onClick={() => setMenu(menu === p.id ? null : p.id)}>
                  {p.name}
                </button>
              </div>
            ))}
            <div className="spacer" style={{ width: (live.length - shownCols.end) * COLUMN_WIDTH }} />
            {editable ? (
              <div className="cell add-column" style={{ width: ADD_WIDTH }}>
                <button type="button" className="add" aria-label="Add a property" onClick={addProperty}>
                  +
                </button>
              </div>
            ) : null}
          </div>
          {rows.slice(shownRows.start, shownRows.end).map((row, i) => {
            const r = shownRows.start + i;
            const here = (column: number) => active !== null && active.row === r && active.column === column;
            const editingHere = (column: number) => editing !== null && editing.row === r && editing.column === column;
            return (
              <div key={row.id} className="grid-row" role="row" aria-rowindex={r + 2} style={{ top: HEADER_HEIGHT + r * ROW_HEIGHT, width, height: ROW_HEIGHT }}>
                <div
                  className={here(0) ? "cell title-cell active" : "cell title-cell"}
                  role="rowheader"
                  aria-colindex={1}
                  aria-selected={here(0)}
                  style={{ width: TITLE_WIDTH }}
                  onClick={() => setActive({ row: r, column: 0 })}
                  onDoubleClick={() => startEditing({ row: r, column: 0 })}
                >
                  {editingHere(0) ? (
                    <TitleEditor
                      title={editing?.typed ?? row.title}
                      onDone={(title) => {
                        stopEditing();
                        if (title !== null && title !== row.title) run(() => renameRow(row.id, title));
                      }}
                    />
                  ) : (
                    <>
                      <span className={row.title.trim() === "" ? "row-title hint" : "row-title"}>{rowTitle(row)}</span>
                      <button type="button" className="link open" aria-label={`Open ${rowTitle(row)}`} onClick={() => openRow(row.id)}>
                        Open
                      </button>
                      {editable ? (
                        <button type="button" className="link" aria-label={`Move ${rowTitle(row)} to the trash`} onClick={() => run(() => trashRow(row.id))}>
                          ×
                        </button>
                      ) : null}
                    </>
                  )}
                </div>
                <div className="spacer" style={{ width: shownCols.start * COLUMN_WIDTH }} />
                {live.slice(shownCols.start, shownCols.end).map((p, j) => {
                  const column = shownCols.start + j + 1;
                  return (
                    <div
                      key={p.id}
                      className={here(column) ? "cell active" : "cell"}
                      role="gridcell"
                      aria-colindex={column + 1}
                      aria-selected={here(column)}
                      aria-label={`${p.name}, ${rowTitle(row)}`}
                      style={{ width: COLUMN_WIDTH }}
                      onClick={() => {
                        setActive({ row: r, column });
                        if (p.type === "checkbox") startEditing({ row: r, column });
                      }}
                      onDoubleClick={() => startEditing({ row: r, column })}
                    >
                      {editingHere(column) ? (
                        <CellEditor
                          property={p}
                          value={row.cells[p.id] ?? null}
                          people={people}
                          typed={editing?.typed}
                          onCancel={stopEditing}
                          onCommit={(parsed) => {
                            stopEditing();
                            run(() => commitCell(writes, row.id, p, parsed));
                          }}
                        />
                      ) : (
                        <CellValue property={p} value={row.cells[p.id] ?? null} kept={row.unconverted[p.id]} people={people} />
                      )}
                    </div>
                  );
                })}
                <div className="spacer" style={{ width: (live.length - shownCols.end) * COLUMN_WIDTH }} />
              </div>
            );
          })}
        </div>
      </div>
      {rows.length === 0 ? <p className="hint">No rows yet.{editable ? " Add one to start." : ""}</p> : null}
      {editable ? (
        <button type="button" className="add-row" onClick={addRow}>
          + New row
        </button>
      ) : null}
      {open === undefined ? null : (
        <PropertyMenu
          key={open.id}
          property={open}
          others={live.filter((p) => p.id !== open.id).map((p) => p.name)}
          canMoveLeft={openIndex > 0}
          canMoveRight={openIndex < live.length - 1}
          onChange={(p) => run(() => writes.setProperty(p))}
          onMove={(d) => run(() => writes.swap(open.id, live[openIndex + d]!.id))}
          onDelete={() => deleteProperty(open)}
          onClose={() => {
            setMenu(null);
            focusGrid();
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

/** Edits a row's title in place: Enter or leaving saves, Escape cancels (null). */
function TitleEditor({ title, onDone }: { title: string; onDone: (title: string | null) => void }) {
  const [text, setText] = useState(title);
  const done = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const el = field.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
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
        if (e.key === "Enter") finish(text);
        if (e.key === "Escape") finish(null);
      }}
      onBlur={() => finish(text)}
    />
  );
}

import { isWritable } from "@workspace/schema/cells";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DatabaseData, DatabaseWrites } from "../rows/databases.ts";
import { CellEditor, CellValue, commitCell, isChosen } from "./Cell.tsx";
import { CellPicker } from "./CellPicker.tsx";
import type { Person } from "./cells.ts";
import { ComputedContext, computeDatabase } from "./computed.ts";
import { swallowSecondClick } from "../ui/Menu.tsx";

type Props = {
  rowId: string;
  data: DatabaseData;
  people: readonly Person[];
  editable: boolean;
  writes: DatabaseWrites;
  onError: (error: unknown) => void;
};

/**
 * A row's properties, above its page's body (M3 PR 3): each live property with its value, edited as in the table.
 * Checkboxes toggle on a click; options, people and relations open a list; other values open an editor. Formulas and rollups show
 * their results (M3 PR 5).
 */
export function RowProperties({ rowId, data, people, editable, writes, onError }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const list = useRef<HTMLDListElement>(null);
  /** The property whose button gets the keyboard back, once it is drawn again. */
  const [back, setBack] = useState<string | null>(null);
  const button = (id: string) => list.current?.querySelector<HTMLElement>(`[data-value="${CSS.escape(id)}"]`) ?? null;
  useEffect(() => {
    if (back === null) return;
    button(back)?.focus();
    setBack(null);
  }, [back]);
  const close = (id: string, keyboard: boolean) => {
    setEditing(null);
    if (keyboard) setBack(id);
  };
  const computed = useMemo(() => computeDatabase(data, people), [data, people]);
  const row = data.rows.find((r) => r.id === rowId);
  const live = data.properties.filter((p) => p.property.deletedAt === null).map((p) => p.property);
  if (row === undefined || live.length === 0) return null;
  const run = (work: () => Promise<unknown>) => void work().catch(onError);
  const picked = live.find((p) => p.id === editing && isChosen(p));
  return (
    <ComputedContext.Provider value={computed}>
    <dl ref={list} className="row-properties" aria-label="Properties">
      {live.map((p) => {
        const value = row.cells[p.id] ?? null;
        const canEdit = editable && (isWritable(p) || p.type === "relation");
        return (
          <div key={p.id} className="row-property">
            <dt>{p.name}</dt>
            <dd>
              {editing === p.id && !isChosen(p) ? (
                <CellEditor
                  property={p}
                  value={value}
                  people={people}
                  onDone={(parsed, byKey) => {
                    close(p.id, byKey);
                    if (parsed !== null) run(() => commitCell(writes, row.id, p, parsed));
                  }}
                />
              ) : canEdit ? (
                <button
                  type="button"
                  className="value"
                  data-value={p.id}
                  aria-label={`${p.name}: change`}
                  onClick={(e) => {
                    // A value that can't be saved keeps its field open, and the keyboard.
                    const refused = list.current?.querySelector<HTMLElement>('.cell-editor [aria-invalid="true"]');
                    if (refused != null) return refused.focus();
                    if (e.detail > 1) return;
                    if (p.type === "checkbox") return run(() => writes.setCells(row.id, { [p.id]: value !== true }));
                    if (isChosen(p) && e.detail === 1) swallowSecondClick();
                    setEditing(p.id);
                  }}
                >
                  <CellValue property={p} value={value} kept={row.unconverted[p.id]} people={people} rowId={row.id} />
                  {(p.type === "relation" ? computed.links(row.id, p.id).length === 0 : value === null && row.unconverted[p.id] === undefined && p.type !== "checkbox") ? (
                    <span className="hint">Empty</span>
                  ) : null}
                </button>
              ) : (
                <CellValue property={p} value={value} kept={row.unconverted[p.id]} people={people} rowId={row.id} />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
    {picked === undefined || !editable ? null : (
      <CellPicker key={picked.id} row={row} property={picked} people={people} writes={writes} anchor={() => button(picked.id)} onError={onError} onClose={(how) => close(picked.id, how !== "outside")} />
    )}
    </ComputedContext.Provider>
  );
}

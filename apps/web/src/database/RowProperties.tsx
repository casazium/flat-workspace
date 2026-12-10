import { isWritable } from "@workspace/schema/cells";
import { useMemo, useState } from "react";
import type { DatabaseData, DatabaseWrites } from "../rows/databases.ts";
import { CellEditor, CellValue, commitCell } from "./Cell.tsx";
import type { Person } from "./cells.ts";
import { ComputedContext, computeDatabase } from "./computed.ts";
import { RelationPicker } from "./RelationPicker.tsx";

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
 * Checkboxes toggle on a click; a relation opens its picker; other values open an editor. Formulas and rollups show
 * their results (M3 PR 5).
 */
export function RowProperties({ rowId, data, people, editable, writes, onError }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const computed = useMemo(() => computeDatabase(data, people), [data, people]);
  const row = data.rows.find((r) => r.id === rowId);
  const live = data.properties.filter((p) => p.property.deletedAt === null).map((p) => p.property);
  if (row === undefined || live.length === 0) return null;
  const run = (work: () => Promise<unknown>) => void work().catch(onError);
  const picked = live.find((p) => p.id === editing && p.type === "relation");
  return (
    <ComputedContext.Provider value={computed}>
    <dl className="row-properties" aria-label="Properties">
      {live.map((p) => {
        const value = row.cells[p.id] ?? null;
        const canEdit = editable && (isWritable(p) || p.type === "relation");
        return (
          <div key={p.id} className="row-property">
            <dt>{p.name}</dt>
            <dd>
              {editing === p.id && p.type !== "relation" ? (
                <CellEditor
                  property={p}
                  value={value}
                  people={people}
                  onCancel={() => setEditing(null)}
                  onCommit={(parsed) => {
                    setEditing(null);
                    run(() => commitCell(writes, row.id, p, parsed));
                  }}
                />
              ) : canEdit ? (
                <button
                  type="button"
                  className="value"
                  aria-label={`${p.name}: change`}
                  onClick={() => (p.type === "checkbox" ? run(() => writes.setCells(row.id, { [p.id]: value !== true })) : setEditing(p.id))}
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
    {picked?.type === "relation" ? (
      <RelationPicker rowId={row.id} rowTitle={row.title} property={picked} writes={writes} onError={onError} onClose={() => setEditing(null)} />
    ) : null}
    </ComputedContext.Provider>
  );
}

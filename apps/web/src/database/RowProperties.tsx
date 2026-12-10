import { isWritable } from "@workspace/schema/cells";
import { useState } from "react";
import type { DatabaseData, DatabaseWrites } from "../rows/databases.ts";
import { CellEditor, CellValue, commitCell } from "./Cell.tsx";
import type { Person } from "./cells.ts";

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
 * Checkboxes toggle on a click; other values open an editor.
 */
export function RowProperties({ rowId, data, people, editable, writes, onError }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const row = data.rows.find((r) => r.id === rowId);
  const live = data.properties.filter((p) => p.property.deletedAt === null).map((p) => p.property);
  if (row === undefined || live.length === 0) return null;
  const run = (work: () => Promise<unknown>) => void work().catch(onError);
  return (
    <dl className="row-properties" aria-label="Properties">
      {live.map((p) => {
        const value = row.cells[p.id] ?? null;
        const canEdit = editable && isWritable(p);
        return (
          <div key={p.id} className="row-property">
            <dt>{p.name}</dt>
            <dd>
              {editing === p.id ? (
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
                  <CellValue property={p} value={value} kept={row.unconverted[p.id]} people={people} />
                  {value === null && row.unconverted[p.id] === undefined && p.type !== "checkbox" ? <span className="hint">Empty</span> : null}
                </button>
              ) : (
                <CellValue property={p} value={value} kept={row.unconverted[p.id]} people={people} />
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

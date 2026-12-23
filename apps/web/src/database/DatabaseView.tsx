import type { Property, View } from "@workspace/schema";
import { useEffect, useMemo, useRef, useState } from "react";
import { freeName, type DatabaseData } from "../rows/databases.ts";
import { DatabaseBoard } from "./DatabaseBoard.tsx";
import { DatabaseTable, type DatabaseTableProps } from "./DatabaseTable.tsx";
import { ViewFilters, ViewSettings, ViewSorts } from "./ViewControls.tsx";
import { ComputedContext, computeDatabase } from "./computed.ts";
import { FormulaEditor } from "./FormulaEditor.tsx";
import { keptOnName, OptionsPanel } from "./PropertyMenu.tsx";
import { applyView, boardColumns, placement, UTC, viewProperties } from "./views.ts";
import { Icon } from "../ui/Icon.tsx";

/** Where the view last open in each database is kept, so a database opens to it again on this device. */
export const viewKey = (databaseId: string) => `fw1:view:${databaseId}`;

export type DatabaseViewProps = DatabaseTableProps & {
  /** Where the open view is remembered; `localStorage` in the app. */
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
};

/** A value as JSON with its keys in order, so two views with the same settings compare equal however they were built. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v,
  );
}

const NO_VIEW: Pick<View, "filters" | "sorts" | "hiddenPropertyIds"> = { filters: [], sorts: [], hiddenPropertyIds: [] };
type Panel = "filters" | "sorts" | "settings" | "add" | null;

/**
 * A database's views (M3 PR 4): tabs for its views, each a table or a board with its own filters, sorts and hidden
 * properties, shared with everyone who sees the database. Rows follow the database's one manual order (M3 plan,
 * question 3) wherever a view has no sorts.
 */
export function DatabaseView(props: DatabaseViewProps) {
  const { data, people, editable, writes, onError, openRow, renameRow, storage = globalThis.localStorage ?? null } = props;
  const [chosen, setChosen] = useState<string | null>(() => {
    try {
      return storage?.getItem(viewKey(data.id)) ?? null;
    } catch {
      return null;
    }
  });
  const [panel, setPanel] = useState<Panel>(null);
  /** The options of the property a board groups by are open. */
  const [options, setOptions] = useState(false);
  const whole = useRef<HTMLDivElement>(null);
  const editOptions = () => whole.current?.querySelector<HTMLElement>(".edit-options") ?? null;
  /** The formula whose editor is open (M3 PR 5b). */
  const [formula, setFormula] = useState<string | null>(null);
  /**
   * Changes to views not yet read back from the device's database. A change shows at once, and the next change builds
   * on it: one made before the last was read back would otherwise start from the old view and undo it.
   */
  const [edits, setEdits] = useState<ReadonlyMap<string, View>>(new Map());
  const stored = data.views.map((v) => v.view);
  const views = stored.map((v) => edits.get(v.id) ?? v);
  // An edit is done with once the device's database holds it, or the view is gone.
  useEffect(() => {
    setEdits((current) => {
      const left = new Map([...current].filter(([id, edit]) => stored.some((v) => v.id === id && canonical(v) !== canonical(edit))));
      return left.size === current.size ? current : left;
    });
    // `stored` is new on every render; data.views is what changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.views]);
  const view = views.find((v) => v.id === chosen) ?? views[0];
  const shape = view ?? NO_VIEW;
  const live = data.properties.map((p) => p.property).filter((p) => p.deletedAt === null);
  const editingProperty = formula === null ? undefined : data.properties.find((p) => p.property.id === formula)?.property;
  const editing = editingProperty?.type === "formula" && editingProperty.deletedAt === null && editable ? editingProperty : undefined;
  // Relations, rollups and formulas, evaluated once per read of the database: cells, filters and sorts all use them.
  const computed = useMemo(() => computeDatabase(data, people), [data, people]);
  const result = useMemo(() => applyView(data, shape, people, UTC, computed), [data, shape, people, computed]);
  // One still without a value is being made, which its own panel says.
  const failing = result.notes.filter((n) => n.reason !== "incomplete").length;
  const run = (work: () => Promise<unknown>) => void work().catch(onError);

  const choose = (id: string) => {
    setChosen(id);
    setPanel(null);
    setOptions(false);
    try {
      storage?.setItem(viewKey(data.id), id);
    } catch {
      // Private browsing may refuse storage: the view stays open until the page is left.
    }
  };
  const change = (next: View) => {
    setEdits((current) => new Map(current).set(next.id, next));
    run(() =>
      writes.setView(next).catch((e: unknown) => {
        // Not written: the view shows as the device holds it.
        setEdits((current) => {
          const left = new Map(current);
          left.delete(next.id);
          return left;
        });
        throw e;
      }),
    );
  };
  const selects = live.filter((p) => p.type === "select");
  const addView = (type: View["type"]) =>
    run(async () => {
      const name = freeName(
        views.map((v) => v.name),
        type === "board" ? "Board" : "Table",
      );
      const id = await writes.addView(data.id, { name, type, filters: [], sorts: [], hiddenPropertyIds: [], ...(type === "board" ? { groupByPropertyId: selects[0]!.id } : {}) });
      choose(id);
    });
  const deleteView = (id: string) =>
    run(async () => {
      await writes.deleteView(id);
      setPanel(null);
      setChosen(null);
    });
  const canReorder = editable && view !== undefined && view.sorts.length === 0;
  const reorder = (rowId: string, index: number) => run(() => writes.moveRows(placement(result.rows, rowId, index)));

  const group: Property | undefined = view?.type === "board" ? live.find((p) => p.id === view.groupByPropertyId && p.type === "select") : undefined;
  const columns = useMemo(() => (group === undefined ? [] : boardColumns(group, result.rows)), [group, result.rows]);
  const moveCard = (rowId: string, optionId: string | null, index: number) => {
    const column = columns.find((c) => c.optionId === optionId);
    const from = columns.find((c) => c.rows.some((r) => r.id === rowId));
    if (column === undefined || from === undefined || group === undefined) return;
    const places = canReorder ? placement(column.rows, rowId, index) : [];
    const cells = from === column ? undefined : { rowId, cells: { [group.id]: optionId } };
    if (places.length === 0 && cells === undefined) return;
    run(() => writes.moveRows(places, cells));
  };

  const toggle = (p: Exclude<Panel, null>) => setPanel(panel === p ? null : p);
  return (
    <ComputedContext.Provider value={computed}>
      <div className="database-view" ref={whole}>
        <ConflictNotice data={data} editable={editable} onReview={setFormula} />
        <div className="view-bar">
          <div className="view-tabs" role="tablist" aria-label="Views">
            {views.map((v) => (
              <button key={v.id} type="button" role="tab" aria-selected={v.id === view?.id} onClick={() => choose(v.id)}>
                <Icon name={v.type === "board" ? "board" : "table"} /> {v.name}
              </button>
            ))}
            {editable ? (
              <button type="button" className="link" aria-expanded={panel === "add"} onClick={() => toggle("add")}>
                + Add a view
              </button>
            ) : null}
          </div>
          {view === undefined ? null : (
            <div className="view-tools">
              <button type="button" className="link" aria-expanded={panel === "filters"} onClick={() => toggle("filters")}>
                Filter{view.filters.length === 0 ? "" : ` (${view.filters.length})`}
              </button>
              <button type="button" className="link" aria-expanded={panel === "sorts"} onClick={() => toggle("sorts")}>
                Sort{view.sorts.length === 0 ? "" : ` (${view.sorts.length})`}
              </button>
              {editable ? (
                <button type="button" className="link" aria-expanded={panel === "settings"} onClick={() => toggle("settings")}>
                  View settings
                </button>
              ) : null}
            </div>
          )}
        </div>
        {panel === "add" ? (
          <div className="view-panel" role="region" aria-label="Add a view">
            <button type="button" className="link" onClick={() => addView("table")}>
              <Icon name="table" /> Table
            </button>
            <button type="button" className="link" disabled={selects.length === 0} onClick={() => addView("board")}>
              <Icon name="board" /> Board
            </button>
            {selects.length === 0 ? <p className="hint">A board groups rows by a select property. Add one to make a board.</p> : null}
          </div>
        ) : null}
        {view !== undefined && panel === "filters" ? (
          <ViewFilters
            filters={view.filters}
            properties={viewProperties(data)}
            people={people}
            related={[data, ...data.related]}
            notes={result.notes}
            editable={editable}
            onChange={(filters) => change({ ...view, filters })}
          />
        ) : null}
        {view !== undefined && panel === "sorts" ? <ViewSorts sorts={view.sorts} properties={viewProperties(data)} editable={editable} onChange={(sorts) => change({ ...view, sorts })} /> : null}
        {view !== undefined && panel === "settings" && editable ? (
          <ViewSettings key={view.id} view={view} properties={live} canDelete={views.length > 1} onChange={change} onDelete={() => deleteView(view.id)} />
        ) : null}
        {panel !== "filters" && failing > 0 ? (
          <p className="hint warning">
            {failing === 1 ? "A filter isn't working as set." : `${failing} filters aren't working as set.`}{" "}
            <button type="button" className="link" onClick={() => setPanel("filters")}>
              See filters
            </button>
          </p>
        ) : null}
        {view?.type === "board" ? (
          group === undefined ? (
            <p className="hint">
              This board's grouping property was deleted or is no longer a select.{" "}
              {editable ? (
                <button type="button" className="link" onClick={() => setPanel("settings")}>
                  Choose another
                </button>
              ) : null}
            </p>
          ) : (
            <DatabaseBoard
              columns={columns}
              property={group}
              shown={live.filter((p) => !view.hiddenPropertyIds.includes(p.id))}
              people={people}
              editable={editable}
              canReorder={canReorder}
              onMove={moveCard}
              onAdd={(optionId) => writes.addRow(data.id, optionId === null ? {} : { [group.id]: optionId })}
              renameRow={renameRow}
              openRow={openRow}
              onError={onError}
              {...(editable ? { onEditOptions: () => keptOnName() || setOptions(!options) } : {})}
            />
          )
        ) : (
          <DatabaseTable
            {...props}
            {...(editable ? { onEditFormula: setFormula } : {})}
            rows={result.rows}
            order={JSON.stringify([view?.id, shape.filters, shape.sorts])}
            hidden={shape.hiddenPropertyIds}
            {...(canReorder ? { onReorder: reorder } : {})}
            {...(view === undefined || !editable ? {} : { onHide: (id: string) => change({ ...view, hiddenPropertyIds: [...view.hiddenPropertyIds, id] }) })}
          />
        )}
        {group === undefined || !options || !editable ? null : (
          <OptionsPanel
            property={group}
            onEdit={(change) => run(() => writes.editProperty(group.id, change))}
            anchor={editOptions}
            onClose={(how) => {
              setOptions(false);
              if (how !== "outside") editOptions()?.focus();
            }}
          />
        )}
        {editing === undefined ? null : (
          <FormulaEditor key={editing.id} data={data} property={editing} people={people} writes={writes} onError={onError} onClose={() => setFormula(null)} />
        )}
      </div>
    </ComputedContext.Provider>
  );
}

/**
 * This person's formula edits that didn't save (M3 PR 5b): another edit reached the server first. Each property with
 * one is named, and opens its formula's editor, where the edit can be used or dismissed.
 */
function ConflictNotice({ data, editable, onReview }: { data: DatabaseData; editable: boolean; onReview: (propertyId: string) => void }) {
  const named = [...new Set(data.conflicts.map((c) => c.propertyId))].flatMap((id) => {
    const p = data.properties.find((x) => x.property.id === id)?.property;
    return p === undefined || p.deletedAt !== null || p.type !== "formula" ? [] : [p];
  });
  if (named.length === 0) return null;
  return (
    <p className="notice formula-conflict-notice" role="status">
      {named.length === 1 ? "Your edit to a formula didn't save:" : "Your edits to some formulas didn't save:"}{" "}
      {named.map((p, i) => (
        <span key={p.id}>
          {i > 0 ? ", " : null}
          {editable ? (
            <button type="button" className="link" onClick={() => onReview(p.id)}>
              {p.name}
            </button>
          ) : (
            p.name
          )}
        </span>
      ))}
    </p>
  );
}

import type { Property, View } from "@workspace/schema";
import { useState } from "react";
import type { DatabaseContent } from "../rows/databases.ts";
import type { Person } from "./cells.ts";
import { needsValue, newFilter, OPERATORS, type Filter, type FilterNote, type Sort } from "./views.ts";
import { Icon } from "../ui/Icon.tsx";

/**
 * Changing a view (M3 PR 4): its filters, sorts, name, grouping and hidden properties. Every change is a new view
 * definition, written at once; the view on screen follows the device's copy, so it works offline.
 */

const NOTES: Record<FilterNote["reason"], string> = {
  gone: "isn't applied: its property was deleted.",
  calculating: "isn't applied until every row's result is ready.",
  operator: "isn't applied: its condition doesn't fit the property's type any more.",
  incomplete: "isn't applied until it has a value.",
  undecodable: "matches no rows: its value doesn't fit the property's type any more.",
};
export const noteText = (note: FilterNote) => `Filter ${note.index + 1} ${NOTES[note.reason]}`;

/** A view name: a visible character, at most 100 characters. */
export const MAX_VIEW_NAME = 100;
export function viewNameProblem(name: string): string | null {
  if (name.trim() === "") return "A view needs a name.";
  if (name.length > MAX_VIEW_NAME) return `A view's name can be at most ${MAX_VIEW_NAME} characters.`;
  return null;
}

type FiltersProps = {
  filters: readonly Filter[];
  properties: readonly Property[];
  people: readonly Person[];
  notes: readonly FilterNote[];
  editable: boolean;
  onChange: (filters: Filter[]) => void;
  /** The databases relations reach, for a relation filter's choice of row. */
  related?: readonly DatabaseContent[];
};

/** A view's filters: rows must match every one. */
export function ViewFilters({ filters, properties, people, notes, editable, onChange, related = [] }: FiltersProps) {
  const set = (i: number, filter: Filter) => onChange(filters.map((f, j) => (j === i ? filter : f)));
  return (
    <div className="view-panel" role="region" aria-label="Filters">
      {filters.length === 0 ? <p className="hint">No filters: every row is shown.</p> : <p className="hint">Rows that match every filter are shown.</p>}
      <ol className="view-rules">
        {filters.map((filter, i) => {
          const property = properties.find((p) => p.id === filter.propertyId);
          const n = i + 1;
          return (
            <li key={i}>
              <select aria-label={`Filter ${n} property`} value={property === undefined ? "" : property.id} disabled={!editable} onChange={(e) => set(i, newFilter(properties.find((p) => p.id === e.target.value)!))}>
                {property === undefined ? <option value="">(deleted property)</option> : null}
                {properties.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              {property === undefined ? null : (
                <>
                  <select
                    aria-label={`Filter ${n} condition`}
                    value={filter.operator}
                    disabled={!editable}
                    onChange={(e) => {
                      const operator = e.target.value as Filter["operator"];
                      const { value, ...rest } = filter;
                      set(i, needsValue(operator) && value !== undefined ? { ...rest, operator, value } : { ...rest, operator });
                    }}
                  >
                    {OPERATORS[property.type as keyof typeof OPERATORS].map((o) => (
                      <option key={o.operator} value={o.operator}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  {needsValue(filter.operator) ? (
                    <FilterValue
                      key={`${filter.propertyId}:${String(filter.value)}`}
                      label={`Filter ${n} value`}
                      property={property}
                      value={filter.value}
                      people={people}
                      related={related}
                      editable={editable}
                      onChange={(value) => set(i, { ...filter, value })}
                    />
                  ) : null}
                </>
              )}
              {editable ? (
                <button type="button" className="link" aria-label={`Remove filter ${n}`} onClick={() => onChange(filters.filter((_, j) => j !== i))}>
                  <Icon name="close" />
                </button>
              ) : null}
            </li>
          );
        })}
      </ol>
      {notes.map((note) => (
        <p key={`${note.index}:${note.reason}`} className="hint warning">
          {noteText(note)}
        </p>
      ))}
      {editable ? (
        <button type="button" className="link" onClick={() => onChange([...filters, newFilter(properties[0]!)])}>
          + Add a filter
        </button>
      ) : null}
    </div>
  );
}

/** The value a filter compares with, edited as its property's type is: choices for selects, people and checkboxes. */
function FilterValue({
  label,
  property,
  value,
  people,
  related,
  editable,
  onChange,
}: {
  label: string;
  property: Property;
  value: unknown;
  people: readonly Person[];
  related: readonly DatabaseContent[];
  editable: boolean;
  onChange: (value: unknown) => void;
}) {
  const [text, setText] = useState(value === undefined || value === null ? "" : String(value));
  const [problem, setProblem] = useState<string | null>(null);
  const choose = (choices: ReadonlyArray<{ id: string; name: string }>, current: string) => (
    <select aria-label={label} value={current} disabled={!editable} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)}>
      <option value="">Choose…</option>
      {choices.map((c) => (
        <option key={c.id} value={c.id}>
          {c.name}
        </option>
      ))}
    </select>
  );
  if (property.type === "select" || property.type === "multiSelect") return choose(property.options, typeof value === "string" ? value : "");
  if (property.type === "person") return choose(people, typeof value === "string" ? value : "");
  if (property.type === "relation") {
    const rows = related.find((d) => d.id === property.targetDatabaseId)?.rows ?? [];
    return choose(
      rows.map((r) => ({ id: r.id, name: r.title || "Untitled" })),
      typeof value === "string" ? value : "",
    );
  }
  if (property.type === "checkbox") {
    return (
      <select aria-label={label} value={value === true ? "yes" : value === false ? "no" : ""} disabled={!editable} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value === "yes")}>
        <option value="">Choose…</option>
        <option value="yes">checked</option>
        <option value="no">not checked</option>
      </select>
    );
  }
  const commit = () => {
    const typed = text.trim();
    if (typed === "") return onChange(undefined);
    // A formula or rollup's value is a number when it reads as one, and text otherwise (a date as YYYY-MM-DD, say):
    // each row's result decides how it compares (formula semantics, section 7).
    if (property.type === "formula" || property.type === "rollup") {
      setProblem(null);
      const n = typed.replace(/[,\s]/g, "");
      const number = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(n) && Number.isFinite(Number(n)) ? Number(n) : null;
      const next = number ?? typed;
      return next === value ? undefined : onChange(next);
    }
    if (property.type === "number") {
      const n = Number(typed.replace(/[,\s]/g, ""));
      if (!Number.isFinite(n) || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(typed.replace(/[,\s]/g, ""))) return setProblem("Enter a number.");
      setProblem(null);
      return n === value ? undefined : onChange(n);
    }
    setProblem(null);
    if (typed !== value) onChange(property.type === "date" ? typed : text);
  };
  return (
    <span className="filter-value">
      <input
        aria-label={label}
        type={property.type === "date" ? "date" : "text"}
        value={text}
        disabled={!editable}
        aria-invalid={problem !== null}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
      {problem === null ? null : (
        <span className="problem" role="alert">
          {problem}
        </span>
      )}
    </span>
  );
}

/** How each direction reads for types not sorted as text; checkboxes sort unchecked before checked. */
const DIRECTIONS: Partial<Record<string, readonly [string, string]>> = {
  date: ["Oldest first", "Newest first"],
  number: ["Smallest first", "Largest first"],
  checkbox: ["Unchecked first", "Checked first"],
};

type SortsProps = { sorts: readonly Sort[]; properties: readonly Property[]; editable: boolean; onChange: (sorts: Sort[]) => void };

/** A view's sorts, first to last; rows they don't order keep the manual order. */
export function ViewSorts({ sorts, properties, editable, onChange }: SortsProps) {
  const set = (i: number, sort: Sort) => onChange(sorts.map((s, j) => (j === i ? sort : s)));
  const unused = properties.filter((p) => !sorts.some((s) => s.propertyId === p.id));
  return (
    <div className="view-panel" role="region" aria-label="Sorts">
      {sorts.length === 0 ? <p className="hint">No sorts: rows are in their own order, which you can change by dragging.</p> : null}
      <ol className="view-rules">
        {sorts.map((sort, i) => {
          const property = properties.find((p) => p.id === sort.propertyId);
          const n = i + 1;
          return (
            <li key={sort.propertyId}>
              <select aria-label={`Sort ${n} property`} value={property?.id ?? ""} disabled={!editable} onChange={(e) => set(i, { ...sort, propertyId: e.target.value })}>
                {property === undefined ? <option value="">(deleted property)</option> : null}
                {properties
                  .filter((p) => p.id === sort.propertyId || !sorts.some((s) => s.propertyId === p.id))
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
              <select aria-label={`Sort ${n} direction`} value={sort.direction} disabled={!editable} onChange={(e) => set(i, { ...sort, direction: e.target.value as Sort["direction"] })}>
                <option value="asc">{DIRECTIONS[property?.type ?? ""]?.[0] ?? "A to Z"}</option>
                <option value="desc">{DIRECTIONS[property?.type ?? ""]?.[1] ?? "Z to A"}</option>
              </select>
              {editable ? (
                <button type="button" className="link" aria-label={`Remove sort ${n}`} onClick={() => onChange(sorts.filter((_, j) => j !== i))}>
                  <Icon name="close" />
                </button>
              ) : null}
            </li>
          );
        })}
      </ol>
      {editable && unused.length > 0 ? (
        <button type="button" className="link" onClick={() => onChange([...sorts, { propertyId: unused[0]!.id, direction: "asc" }])}>
          + Add a sort
        </button>
      ) : null}
    </div>
  );
}

type SettingsProps = {
  view: View;
  /** Every live property of the database. */
  properties: readonly Property[];
  /** The view can be deleted: it isn't the database's last. */
  canDelete: boolean;
  onChange: (view: View) => void;
  onDelete: () => void;
};

/** A view's name, a board's grouping, the properties it hides, and deleting it. */
export function ViewSettings({ view, properties, canDelete, onChange, onDelete }: SettingsProps) {
  const [name, setName] = useState(view.name);
  const [problem, setProblem] = useState<string | null>(null);
  const selects = properties.filter((p) => p.type === "select");
  const saveName = () => {
    const wrong = viewNameProblem(name);
    setProblem(wrong);
    if (wrong === null && name !== view.name) onChange({ ...view, name });
  };
  return (
    <div className="view-panel" role="region" aria-label="View settings">
      <label>
        View name{" "}
        <input value={name} aria-invalid={problem !== null} maxLength={MAX_VIEW_NAME + 1} onChange={(e) => setName(e.target.value)} onBlur={saveName} onKeyDown={(e) => e.key === "Enter" && saveName()} />
      </label>
      {problem === null ? null : (
        <span className="problem" role="alert">
          {problem}
        </span>
      )}
      {view.type === "board" ? (
        <label>
          Group by{" "}
          <select value={selects.some((p) => p.id === view.groupByPropertyId) ? view.groupByPropertyId : ""} onChange={(e) => e.target.value !== "" && onChange({ ...view, groupByPropertyId: e.target.value })}>
            {selects.some((p) => p.id === view.groupByPropertyId) ? null : <option value="">Choose a select…</option>}
            {selects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <fieldset>
        <legend>Shown properties</legend>
        {properties.map((p) => (
          <label key={p.id} className="check-label">
            <input
              type="checkbox"
              checked={!view.hiddenPropertyIds.includes(p.id)}
              onChange={(e) => onChange({ ...view, hiddenPropertyIds: e.target.checked ? view.hiddenPropertyIds.filter((id) => id !== p.id) : [...view.hiddenPropertyIds, p.id] })}
            />{" "}
            {p.name}
          </label>
        ))}
      </fieldset>
      <button type="button" className="link danger" disabled={!canDelete} title={canDelete ? undefined : "A database keeps at least one view."} onClick={onDelete}>
        Delete this view
      </button>
    </div>
  );
}



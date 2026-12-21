import type { Property } from "@workspace/schema";
import { isWritable, type Unconverted } from "@workspace/schema/cells";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import type { DatabaseWrites } from "../rows/databases.ts";
import { cellText, editText, fits, parseCell, TYPE_NAMES, type Parsed, type Person } from "./cells.ts";
import { useComputed } from "./computed.ts";
import { optionTint } from "./tints.ts";

/**
 * One cell, shown and edited (M3 PR 3). A value of another type, from a type change the server hasn't converted yet,
 * shows greyed until it has. So does one a type change set aside (`kept`), which comes back if the type changes back.
 */
export function CellValue({ property, value, kept, people, rowId }: { property: Property; value: unknown; kept?: Unconverted | undefined; people: readonly Person[]; rowId?: string }) {
  const computed = useComputed();
  if ((value === null || value === undefined) && kept !== undefined) {
    return (
      <span className="kept" title={`Kept from when this was a ${TYPE_NAMES[kept.property.type].toLowerCase()} property. It comes back if the type changes back.`}>
        {cellText(kept.property, kept.value, people)}
      </span>
    );
  }
  if (!isWritable(property)) {
    if (computed === null || rowId === undefined) return <span className="hint">—</span>;
    if (property.type === "relation") {
      return (
        <span className="chips">
          {computed.links(rowId, property.id).map((l) => (
            <span key={l.edgeId} className="chip link-chip">
              {l.title || "Untitled"}
            </span>
          ))}
        </span>
      );
    }
    // A formula or rollup's result; an Error shows its code, with why in its title.
    const cell = computed.cell(rowId, property.id);
    const text = computed.text(rowId, property);
    if (cell?.kind === "error") return <span className="computed error" title={cell.reason ?? cell.error}>{text}</span>;
    if (cell !== undefined && cell.kind !== "value") return <span className="computed hint">{text}</span>;
    return <span className="computed">{text}</span>;
  }
  if (!fits(property, value, people)) {
    return (
      <span className="kept" title="Waiting for the server to convert this value to the property's type.">
        {typeof value === "string" ? value : JSON.stringify(value)}
      </span>
    );
  }
  if (property.type === "checkbox") {
    return <span className={value === true ? "check on" : "check"} role="img" aria-label={value === true ? "Checked" : "Not checked"} />;
  }
  if (property.type === "select" || property.type === "multiSelect") {
    const ids = value === null || value === undefined ? [] : Array.isArray(value) ? value : [value];
    return (
      <span className="chips">
        {ids.map((id) => (
          <span key={String(id)} className="chip" data-tint={optionTint(property.options, id)}>
            {property.options.find((o) => o.id === id)?.name}
          </span>
        ))}
      </span>
    );
  }
  if (property.type === "url" && typeof value === "string") {
    return (
      <a href={value} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
        {value}
      </a>
    );
  }
  return <>{cellText(property, value, people)}</>;
}

/** Writes a parsed value, and any new options it names, in one change. */
export const commitCell = (writes: DatabaseWrites, rowId: string, property: Property, parsed: Extract<Parsed, { ok: true }>): Promise<void> =>
  writes.setCells(rowId, { [property.id]: parsed.value }, parsed.newOptions.length === 0 ? {} : { [property.id]: parsed.newOptions });

type EditorProps = {
  property: Property;
  value: unknown;
  people: readonly Person[];
  /** What a person typed to start editing, replacing the value; undefined keeps the value. */
  typed?: string | undefined;
  onCommit: (parsed: Extract<Parsed, { ok: true }>) => void;
  onCancel: () => void;
};

/**
 * Edits one cell. Enter or leaving the field saves; Escape cancels. A value the property can't hold is refused here,
 * with the reason, before it is written. Selects take option names; a name that isn't an option yet becomes one.
 */
export function CellEditor({ property, value, people, typed, onCommit, onCancel }: EditorProps) {
  const [text, setText] = useState(typed ?? editText(property, value, people));
  const [problem, setProblem] = useState<string | null>(null);
  const done = useRef(false);
  const field = useRef<HTMLInputElement & HTMLSelectElement>(null);
  // Before the browser handles another key: what a person types next goes into the field, not the table.
  useLayoutEffect(() => {
    const el = field.current;
    el?.focus();
    if (el?.getAttribute("type") === "text") (el as HTMLInputElement).setSelectionRange(el.value.length, el.value.length);
  }, []);
  const save = (from: string) => {
    if (done.current) return;
    const parsed = parseCell(property, from, people);
    if (!parsed.ok) return setProblem(parsed.problem);
    done.current = true;
    onCommit(parsed);
  };
  const cancel = () => {
    if (done.current) return;
    done.current = true;
    onCancel();
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      save(text);
    }
    if (e.key === "Escape") {
      e.preventDefault();
      cancel();
    }
  };
  const label = `Edit ${property.name}`;
  const invalid = problem === null ? {} : { "aria-invalid": true, "aria-describedby": `${property.id}-problem` };
  const shown =
    property.type === "person" ? (
      <select
        ref={field}
        aria-label={label}
        value={people.some((p) => p.name === text) ? text : ""}
        onChange={(e) => {
          setText(e.target.value);
          save(e.target.value);
        }}
        onKeyDown={onKey}
        onBlur={cancel}
      >
        <option value="">No one</option>
        {people.map((p) => (
          <option key={p.id} value={p.name}>
            {p.name}
          </option>
        ))}
      </select>
    ) : (
      <input
        ref={field}
        aria-label={label}
        type={property.type === "date" ? "date" : "text"}
        inputMode={property.type === "number" ? "decimal" : undefined}
        list={"options" in property ? `${property.id}-options` : undefined}
        placeholder={property.type === "multiSelect" ? "Options, separated by commas" : undefined}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setProblem(null);
        }}
        onKeyDown={onKey}
        onBlur={() => save(text)}
        {...invalid}
      />
    );
  return (
    <span className="cell-editor">
      {shown}
      {"options" in property ? (
        <datalist id={`${property.id}-options`}>
          {property.options.map((o) => (
            <option key={o.id} value={o.name} />
          ))}
        </datalist>
      ) : null}
      {problem === null ? null : (
        <span className="problem" id={`${property.id}-problem`} role="alert">
          {problem}
        </span>
      )}
    </span>
  );
}

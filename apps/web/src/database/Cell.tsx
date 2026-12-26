import type { Property } from "@workspace/schema";
import { isWritable, type Unconverted } from "@workspace/schema/cells";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { DatabaseWrites } from "../rows/databases.ts";
import { cellText, editText, fits, parseCell, TYPE_NAMES, type Parsed, type Person } from "./cells.ts";
import { useComputed } from "./computed.ts";
import { optionTint } from "./tints.ts";
import { placeMenu } from "../ui/Menu.tsx";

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

/** The types whose value is chosen from a list rather than typed (CellPicker.tsx). */
export const isChosen = (property: Property): boolean => ["select", "multiSelect", "person", "relation"].includes(property.type);

type EditorProps = {
  property: Property;
  value: unknown;
  people: readonly Person[];
  /** What a person typed to start editing, replacing the value; undefined keeps the value. */
  typed?: string | undefined;
  /** The value typed, or null when there's nothing to write; `byKey` when Enter or Escape ended it, not a press elsewhere. */
  onDone: (parsed: Extract<Parsed, { ok: true }> | null, byKey: boolean) => void;
};

/**
 * Edits one cell by typing. Enter or leaving the field saves; Escape cancels. A value the property can't hold is refused
 * here, with the reason, before it is written. Text left as it was writes nothing: a click opens a cell, so passing
 * through one must not cut a date's time off, or drop a value kept from a type change.
 */
export function CellEditor({ property, value, people, typed, onDone }: EditorProps) {
  // As it was when opened: a change that arrives meanwhile isn't undone by leaving this.
  const [before] = useState(() => editText(property, value, people));
  // A date field takes no loose characters: it opens as it is.
  const [text, setText] = useState(property.type === "date" ? before : (typed ?? before));
  const [problem, setProblem] = useState<string | null>(null);
  const done = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  // Before the browser handles another key: what a person types next goes into the field, not the table.
  useLayoutEffect(() => {
    const el = field.current;
    el?.focus();
    if (el?.getAttribute("type") === "text") el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const finish = (parsed: Extract<Parsed, { ok: true }> | null, byKey: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone(parsed, byKey);
  };
  const save = (byKey: boolean) => {
    if (done.current) return;
    // Half a date reads as none at all.
    if (field.current?.validity?.badInput === true) return setProblem("Finish the date, or clear it.");
    if (text === before) return finish(null, byKey);
    const parsed = parseCell(property, text, people);
    if (!parsed.ok) return setProblem(parsed.problem);
    finish(parsed, byKey);
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      save(true);
    }
    if (e.key === "Escape") {
      e.preventDefault();
      finish(null, true);
    }
  };
  return (
    <span className="cell-editor">
      <input
        ref={field}
        aria-label={`Edit ${property.name}`}
        type={property.type === "date" ? "date" : "text"}
        inputMode={property.type === "number" ? "decimal" : undefined}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setProblem(null);
        }}
        onKeyDown={onKey}
        onBlur={() => save(false)}
        {...(problem === null ? {} : { "aria-invalid": true, "aria-describedby": `${property.id}-problem` })}
      />
      {problem === null ? null : <Problem id={`${property.id}-problem`} beside={field} text={problem} />}
    </span>
  );
}

/** Why a value was refused, beside its field: drawn over the table, whose rows are too low to hold it. */
function Problem({ id, beside, text }: { id: string; beside: RefObject<HTMLElement | null>; text: string }) {
  const note = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const place = () => {
      const [el, field] = [note.current, beside.current];
      if (el === null || field === null) return;
      const { left, top } = placeMenu(field.getBoundingClientRect(), { width: el.offsetWidth, height: el.offsetHeight }, { width: document.documentElement.clientWidth, height: window.innerHeight }, "start");
      Object.assign(el.style, { left: `${left}px`, top: `${top}px` });
    };
    place();
    window.addEventListener("scroll", place, true);
    // Its column may change width while it is open (decision 0161).
    const sized = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (beside.current !== null) sized?.observe(beside.current);
    return () => {
      window.removeEventListener("scroll", place, true);
      sized?.disconnect();
    };
  }, [beside, text]);
  return (
    <span ref={note} className="problem" id={id} role="alert">
      {text}
    </span>
  );
}

import { MAX_PROPERTY_NAME_UNITS, type Property } from "@workspace/schema";
import { isWritable } from "@workspace/schema/cells";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { MAX_OPTION_NAME, nameProblem, optionNameProblem, PICKABLE_TYPES, retyped, type PickableType } from "../rows/databases.ts";
import { Icon } from "../ui/Icon.tsx";
import { Menu } from "../ui/Menu.tsx";
import { Popover, type Closing } from "../ui/Popover.tsx";
import { TYPE_NAMES } from "./cells.ts";
import { TOTALS, type TotalKind } from "./totals.ts";
import { optionTint, TINT_NAMES, TINTS } from "./tints.ts";

/** A change to a property, given it as the device holds it when the change is written (`editProperty`). */
export type Edit = (change: (property: Property) => Property) => void;

/**
 * Whether a settings panel is open on a name that can't be used, which gets the keyboard back: the button that opened
 * the panel, or another like it, mustn't close it and lose the name either.
 */
export function keptOnName(): boolean {
  const field = document.querySelector<HTMLElement>('.name-field [aria-invalid="true"]');
  field?.focus();
  return field !== null;
}

type Props = {
  property: Property;
  /** The other live properties' names: a name must differ from them. */
  others: readonly string[];
  /** Whether it can move left or right among the properties shown. */
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onEdit: Edit;
  onMove: (direction: -1 | 1) => void;
  onDelete: () => void;
  /** Hides the property in the view it was opened from (M3 PR 4). */
  onHide?: () => void;
  /** Its column's width in this view (decision 0161). */
  width?: WidthProps;
  /** What stands under it in this view (decision 0172). */
  total?: TotalProps;
  /** Opens a formula's editor (M3 PR 5b). */
  onEditFormula?: () => void;
  /** What it opens beside. */
  anchor: () => Element | null;
  onClose: (how: Closing) => void;
};

/**
 * A property's settings (M3 PR 3), under its column's heading (decision 0130): its name, its type, a select's options,
 * where it sits, and deleting it. A type change keeps every value: the server converts what it can and sets aside the
 * rest until the type changes back. Relations, formulas and rollups keep their type (M3 PR 5): links and results don't
 * convert, and the server refuses the change (decision 0047).
 */
export function PropertyMenu({ property, others, canMoveLeft, canMoveRight, onEdit, onMove, onDelete, onHide, width, total, onEditFormula, anchor, onClose }: Props) {
  const refused = useRef(new Set<string>());
  const typeFixed = !isWritable(property);
  return (
    <Popover
      className="property-menu"
      label={`Property ${property.name}`}
      anchor={anchor}
      // A press outside leaves it open on a name that can't be used, which says why.
      onClose={(how) => (how === "outside" && refused.current.size > 0 ? undefined : onClose(how))}
    >
      <NameField
        id="property"
        label="Name"
        value={property.name}
        maxLength={MAX_PROPERTY_NAME_UNITS + 1}
        check={(name) => nameProblem(name, others)}
        refused={refused}
        first
        onSave={(name) => onEdit((p) => ({ ...p, name }))}
        onEnter={() => onClose("done")}
      />
      <label>
        Type
        <select
          value={property.type}
          disabled={typeFixed}
          onChange={(e) => {
            const type = e.target.value as PickableType;
            onEdit((p) => (p.type === type ? p : retyped(p, type)));
          }}
        >
          {(typeFixed ? [property.type] : PICKABLE_TYPES).map((t) => (
            <option key={t} value={t}>
              {TYPE_NAMES[t]}
            </option>
          ))}
        </select>
      </label>
      {typeFixed ? <p className="hint">Relations, formulas and rollups keep their type.</p> : null}
      <Options property={property} onEdit={onEdit} refused={refused} />
      {property.type === "formula" && onEditFormula !== undefined ? (
        <button type="button" onClick={onEditFormula}>
          Edit formula
        </button>
      ) : null}
      {total === undefined ? null : <TotalChoice {...total} />}
      {width === undefined ? null : <WidthLine {...width} />}
      <div className="actions">
        <button type="button" className="link" disabled={!canMoveLeft} onClick={() => onMove(-1)}>
          Move left
        </button>
        <button type="button" className="link" disabled={!canMoveRight} onClick={() => onMove(1)}>
          Move right
        </button>
        {onHide === undefined ? null : (
          <button type="button" className="link" onClick={onHide}>
            Hide in this view
          </button>
        )}
        <button type="button" className="link danger" onClick={onDelete}>
          Delete property
        </button>
        <button type="button" className="link" onClick={() => onClose("done")}>
          Close
        </button>
      </div>
    </Popover>
  );
}

export type TotalProps = { kinds: readonly TotalKind[]; kind: TotalKind | null; onChange: (kind: TotalKind | null) => void };

/** What stands under a column. */
function TotalChoice({ kinds, kind, onChange }: TotalProps) {
  return (
    <label>
      Total
      <select value={kind ?? ""} onChange={(e) => onChange(kinds.find((k) => k === e.target.value) ?? null)}>
        <option value="">None</option>
        {kinds.map((k) => (
          <option key={k} value={k}>
            {TOTALS[k]}
          </option>
        ))}
      </select>
    </label>
  );
}

export type WidthProps = {
  /** As it is drawn, in pixels. */
  width: number;
  canNarrow: boolean;
  canWiden: boolean;
  /** Whether it has a width of its own to give up. */
  canReset: boolean;
  onStep: (direction: -1 | 1) => void;
  onFit: () => void;
  onReset: () => void;
};

/** A column's width by buttons, for a finger, which can't hold a column's edge, and for the keyboard (decision 0161). */
function WidthLine({ width, canNarrow, canWiden, canReset, onStep, onFit, onReset }: WidthProps) {
  return (
    <div className="width-line" role="group" aria-label="Width">
      <span>
        Width <output>{width} px</output>
      </span>
      <div className="actions">
        <button type="button" className="link" aria-disabled={!canNarrow} onClick={() => canNarrow && onStep(-1)}>
          Narrower
        </button>
        <button type="button" className="link" aria-disabled={!canWiden} onClick={() => canWiden && onStep(1)}>
          Wider
        </button>
        <button type="button" className="link" onClick={onFit}>
          Fit to values
        </button>
        <button type="button" className="link" aria-disabled={!canReset} onClick={() => canReset && onReset()}>
          Reset
        </button>
      </div>
    </div>
  );
}

/** A column's width and total alone: for the names' column, which has no other settings, and for someone who can only view. */
export function WidthMenu({ name, width, total, anchor, onClose }: { name: string; width: WidthProps; total?: TotalProps | undefined; anchor: () => Element | null; onClose: (how: Closing) => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector<HTMLElement>('button[aria-disabled="false"]')?.focus(), []);
  return (
    <Popover className="property-menu" label={`Column ${name}`} anchor={anchor} onClose={onClose}>
      <div ref={box}>
        <WidthLine {...width} />
        {total === undefined ? null : <TotalChoice {...total} />}
      </div>
      <div className="actions">
        <button type="button" className="link" onClick={() => onClose("done")}>
          Close
        </button>
      </div>
    </Popover>
  );
}

/** A select's options alone, for a board, which has no column headings to open its property's settings from. */
export function OptionsPanel({ property, onEdit, anchor, onClose }: Pick<Props, "property" | "onEdit" | "anchor" | "onClose">) {
  const refused = useRef(new Set<string>());
  return (
    <Popover className="property-menu" label={`Options of ${property.name}`} anchor={anchor} align="end" onClose={(how) => (how === "outside" && refused.current.size > 0 ? undefined : onClose(how))}>
      <Options property={property} onEdit={onEdit} refused={refused} first />
      <div className="actions">
        <button type="button" className="link" onClick={() => onClose("done")}>
          Close
        </button>
      </div>
    </Popover>
  );
}

/** A select's options: each one's colour, its name and removing it, and adding one. */
function Options({ property, onEdit, refused, first = false }: { property: Property; onEdit: Edit; refused: RefObject<Set<string>>; first?: boolean }) {
  const [option, setOption] = useState("");
  const adding = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (first) adding.current?.focus();
  }, [first]);
  if (!("options" in property)) return null;
  const { options } = property;
  type Listed = (typeof options)[number];
  const change = (to: (options: Listed[]) => Listed[]) => onEdit((p) => ("options" in p ? { ...p, options: to(p.options) } : p));
  const add = (e: FormEvent) => {
    e.preventDefault();
    const name = option.trim();
    setOption("");
    if (name === "") return;
    const id = `opt_${crypto.randomUUID()}`;
    change((all) => (all.some((o) => o.name === name) ? all : [...all, { id, name }]));
  };
  return (
    <section aria-label="Options">
      <ul className="options">
        {options.map((o) => {
          const tint = optionTint(options, o.id)!;
          return (
            <li key={o.id}>
              <Menu
                className="tint"
                label={`Colour of ${o.name}: ${TINT_NAMES[tint]}`}
                items={TINTS.map((t) => ({ label: TINT_NAMES[t], tint: t, checked: t === tint, onSelect: () => change((all) => all.map((x) => (x.id === o.id ? { ...x, color: t } : x))) }))}
              >
                <span className="dot" data-tint={tint} />
              </Menu>
              <NameField
                id={o.id}
                label={`Name of option ${o.name}`}
                bare
                value={o.name}
                maxLength={MAX_OPTION_NAME + 1}
                check={(name) => optionNameProblem(name, options.filter((x) => x.id !== o.id).map((x) => x.name))}
                refused={refused}
                onSave={(name) => change((all) => all.map((x) => (x.id === o.id ? { ...x, name: name.trim() } : x)))}
              />
              <button
                type="button"
                className="link"
                aria-label={`Remove option ${o.name}`}
                // The others keep the colours they show, which without a stored one come from their places.
                onClick={() => change((all) => all.map((x) => ({ ...x, color: optionTint(all, x.id)! })).filter((x) => x.id !== o.id))}
              >
                <Icon name="close" />
              </button>
            </li>
          );
        })}
      </ul>
      <form onSubmit={add}>
        <input ref={adding} aria-label="New option" placeholder="New option" value={option} maxLength={MAX_OPTION_NAME} onChange={(e) => setOption(e.target.value)} />
        <button type="submit">Add option</button>
      </form>
    </section>
  );
}

type NameFieldProps = {
  id: string;
  label: string;
  /** Its label is for screen readers only. */
  bare?: boolean;
  value: string;
  maxLength: number;
  check: (name: string) => string | null;
  /** The fields now holding a name that can't be used. */
  refused: RefObject<Set<string>>;
  /** It takes the keyboard as it opens. */
  first?: boolean;
  onSave: (name: string) => void;
  onEnter?: () => void;
};

/** A name saved by Enter and by leaving it; Escape, which closes what it's in, drops it. */
function NameField({ id, label, bare = false, value, maxLength, check, refused, first = false, onSave, onEnter }: NameFieldProps) {
  const [text, setText] = useState(value);
  const [problem, setProblem] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const saved = useRef(value);
  const dropped = useRef(false);
  useEffect(() => {
    if (!first) return;
    field.current?.focus();
    field.current?.select();
  }, [first]);
  useEffect(() => () => void refused.current.delete(id), [refused, id]);
  // Renamed elsewhere: shown, unless something else is being typed here.
  useEffect(() => {
    const was = saved.current;
    saved.current = value;
    setText((t) => (t === was ? value : t));
  }, [value]);
  const save = (): boolean => {
    if (dropped.current) return false;
    const wrong = text === saved.current ? null : check(text);
    setProblem(wrong);
    if (wrong !== null) return refused.current.add(id), false;
    refused.current.delete(id);
    if (text !== saved.current) {
      saved.current = text;
      onSave(text);
    }
    return true;
  };
  const input = (
    <input
      ref={field}
      aria-label={bare ? label : undefined}
      value={text}
      maxLength={maxLength}
      onChange={(e) => {
        setText(e.target.value);
        setProblem(null);
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") dropped.current = true;
        if (e.key !== "Enter") return;
        e.preventDefault();
        if (save()) onEnter?.();
      }}
      onBlur={save}
      {...(problem === null ? {} : { "aria-invalid": true, "aria-describedby": `${id}-name-problem` })}
    />
  );
  return (
    <div className="name-field">
      {bare ? (
        input
      ) : (
        <label>
          {label}
          {input}
        </label>
      )}
      {problem === null ? null : (
        <p className="problem" id={`${id}-name-problem`} role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

import { MAX_PROPERTY_NAME_UNITS, type Property } from "@workspace/schema";
import { isWritable } from "@workspace/schema/cells";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { nameProblem, PICKABLE_TYPES, retyped, type PickableType } from "../rows/databases.ts";
import { TYPE_NAMES } from "./cells.ts";
import { optionTint } from "./tints.ts";

type Props = {
  property: Property;
  /** The other live properties' names: a name must differ from them. */
  others: readonly string[];
  /** Whether it can move left or right among the properties shown. */
  canMoveLeft: boolean;
  canMoveRight: boolean;
  onChange: (property: Property) => void;
  onMove: (direction: -1 | 1) => void;
  onDelete: () => void;
  /** Hides the property in the view it was opened from (M3 PR 4). */
  onHide?: () => void;
  /** Opens a formula's editor (M3 PR 5b). */
  onEditFormula?: () => void;
  onClose: () => void;
};

/**
 * A property's settings (M3 PR 3): its name, its type, a select's options, where it sits, and deleting it. A type
 * change keeps every value: the server converts what it can and sets aside the rest until the type changes back.
 * Relations, formulas and rollups keep their type (M3 PR 5): links and results don't convert, and the server refuses
 * the change (decision 0047).
 */
export function PropertyMenu({ property, others, canMoveLeft, canMoveRight, onChange, onMove, onDelete, onHide, onEditFormula, onClose }: Props) {
  const [name, setName] = useState(property.name);
  const [problem, setProblem] = useState<string | null>(null);
  const [option, setOption] = useState("");
  const nameField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameField.current?.focus();
    nameField.current?.select();
  }, []);
  const rename = (e: FormEvent) => {
    e.preventDefault();
    if (name === property.name) return onClose();
    const wrong = nameProblem(name, others);
    if (wrong !== null) return setProblem(wrong);
    onChange({ ...property, name, version: property.version + 1 });
    onClose();
  };
  const addOption = (e: FormEvent) => {
    e.preventDefault();
    const named = option.trim();
    if (named === "" || !("options" in property) || property.options.some((o) => o.name === named)) return setOption("");
    onChange({ ...property, version: property.version + 1, options: [...property.options, { id: `opt_${crypto.randomUUID()}`, name: named }] } as Property);
    setOption("");
  };
  const typeFixed = !isWritable(property);
  return (
    <div
      className="property-menu"
      role="dialog"
      aria-label={`Property ${property.name}`}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <form onSubmit={rename}>
        <label>
          Name
          <input
            ref={nameField}
            value={name}
            maxLength={MAX_PROPERTY_NAME_UNITS + 1}
            onChange={(e) => {
              setName(e.target.value);
              setProblem(null);
            }}
            {...(problem === null ? {} : { "aria-invalid": true, "aria-describedby": "property-name-problem" })}
          />
        </label>
        <button type="submit">Save name</button>
        {problem === null ? null : (
          <p className="problem" id="property-name-problem" role="alert">
            {problem}
          </p>
        )}
      </form>
      <label>
        Type
        <select
          value={property.type}
          disabled={typeFixed}
          onChange={(e) => {
            const type = e.target.value as PickableType;
            if (type !== property.type) onChange(retyped(property, type));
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
      {"options" in property ? (
        <section aria-label="Options">
          <ul className="options">
            {property.options.map((o) => (
              <li key={o.id}>
                <span className="chip" data-tint={optionTint(property.options, o.id)}>
                  {o.name}
                </span>
                <button
                  type="button"
                  className="link"
                  aria-label={`Remove option ${o.name}`}
                  onClick={() => onChange({ ...property, version: property.version + 1, options: property.options.filter((x) => x.id !== o.id) } as Property)}
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
          <form onSubmit={addOption}>
            <input aria-label="New option" placeholder="New option" value={option} maxLength={200} onChange={(e) => setOption(e.target.value)} />
            <button type="submit">Add option</button>
          </form>
        </section>
      ) : null}
      {property.type === "formula" && onEditFormula !== undefined ? (
        <button type="button" onClick={onEditFormula}>
          Edit formula
        </button>
      ) : null}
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
        <button type="button" className="link" onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

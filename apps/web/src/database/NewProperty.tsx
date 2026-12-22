import { MAX_PROPERTY_NAME_UNITS, type Property } from "@workspace/schema";
import { TITLE_NAME, titlePropertyId } from "@workspace/schema/title";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { freeName, nameProblem, PICKABLE_TYPES, type DatabaseChoice, type DatabaseData, type DatabaseWrites, type PickableType } from "../rows/databases.ts";
import { TYPE_NAMES } from "./cells.ts";
import { Popover, type Closing } from "../ui/Popover.tsx";

type Aggregate = Extract<Property, { type: "rollup" }>["aggregate"];
/** How a rollup reads, in the order offered. */
export const AGGREGATES: ReadonlyArray<{ aggregate: Aggregate; label: string }> = [
  { aggregate: "showAll", label: "Show every value" },
  { aggregate: "count", label: "Count the rows" },
  { aggregate: "sum", label: "Sum" },
  { aggregate: "average", label: "Average" },
  { aggregate: "min", label: "Smallest" },
  { aggregate: "max", label: "Largest" },
];
/** The types a new property may have: those a person edits, and relations and rollups (M3 PR 5). */
export const NEW_TYPES = [...PICKABLE_TYPES, "relation", "rollup", "formula"] as const;
type NewType = (typeof NEW_TYPES)[number];

type Props = {
  data: Pick<DatabaseData, "id" | "title" | "properties" | "related">;
  writes: Pick<DatabaseWrites, "addProperty" | "addRelation" | "addRollup" | "addFormula">;
  /** The databases a relation may link to: this workspace's, in this database's section. */
  loadDatabases: () => Promise<DatabaseChoice[]>;
  /** The new property's id, and whether it is a formula, whose editor opens next. */
  onAdded: (id: string, formula: boolean) => void;
  /** What it opens beside. */
  anchor: () => Element | null;
  onClose: (how: Closing) => void;
  onError: (error: unknown) => void;
};

const liveNames = (properties: Pick<DatabaseData, "properties">["properties"]) => properties.filter((p) => p.property.deletedAt === null).map((p) => p.property.name);

/** What a rollup may read on the related rows: their name, and every live property. */
export function rollupTargets(data: Pick<DatabaseData, "id" | "properties" | "related">, relationId: string): Array<{ id: string; name: string }> {
  const relation = data.properties.find((p) => p.property.id === relationId)?.property;
  if (relation?.type !== "relation") return [];
  const target = relation.targetDatabaseId === data.id ? data : data.related.find((d) => d.id === relation.targetDatabaseId);
  if (target === undefined) return [];
  return [{ id: titlePropertyId(target.id), name: TITLE_NAME }, ...target.properties.filter((p) => p.property.deletedAt === null).map((p) => ({ id: p.property.id, name: p.property.name }))];
}

/**
 * Adding a property (M3 PR 5): its name and type first. A relation names the database it links to and, if wanted, the
 * property that mirrors it there; a rollup names a relation, what to read on the related rows, and how to sum it up.
 * Relations and rollups can't be made by changing another property's type: links and results don't convert.
 */
export function NewProperty({ data, writes, loadDatabases, onAdded, anchor, onClose, onError }: Props) {
  const taken = liveNames(data.properties);
  const relations = data.properties.map((p) => p.property).filter((p): p is Extract<Property, { type: "relation" }> => p.type === "relation" && p.deletedAt === null);
  const [name, setName] = useState(freeName(taken));
  const [type, setType] = useState<NewType>("text");
  const [problem, setProblem] = useState<string | null>(null);
  const [databases, setDatabases] = useState<DatabaseChoice[] | null>(null);
  const [target, setTarget] = useState("");
  const [twoWay, setTwoWay] = useState(true);
  const [backName, setBackName] = useState(data.title.trim() === "" ? "Related" : data.title.trim());
  const [relationId, setRelationId] = useState(relations[0]?.id ?? "");
  const targets = rollupTargets(data, relationId);
  const [targetProperty, setTargetProperty] = useState("");
  const [aggregate, setAggregate] = useState<Aggregate>("showAll");
  const nameField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameField.current?.focus();
    nameField.current?.select();
  }, []);
  useEffect(() => {
    if (type !== "relation" || databases !== null) return;
    let live = true;
    loadDatabases().then(
      (found) => {
        if (!live) return;
        setDatabases(found);
        setTarget((t) => (t === "" ? (found.find((d) => d.id !== data.id) ?? found[0])?.id ?? "" : t));
      },
      (e: unknown) => {
        if (live) onError(e);
      },
    );
    return () => {
      live = false;
    };
  }, [type, databases, loadDatabases, data.id, onError]);
  const chosenProperty = targets.some((t) => t.id === targetProperty) ? targetProperty : (targets[0]?.id ?? "");

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const wrong = nameProblem(name, taken);
    if (wrong !== null) return setProblem(wrong);
    if (type === "relation") {
      if (target === "") return setProblem("Choose a database to link to.");
      if (twoWay) {
        // The mirror's name must be free on the other database, as far as this device knows it.
        const there = target === data.id ? [...taken, name] : (databases?.find((d) => d.id === target)?.propertyNames ?? []);
        const back = nameProblem(backName, there);
        if (back !== null) return setProblem(`The other side's name: ${back.charAt(0).toLowerCase()}${back.slice(1)}`);
      }
      return void writes.addRelation(data.id, name, target, twoWay ? { name: backName } : undefined).then((id) => onAdded(id, false), onError);
    }
    if (type === "rollup") {
      if (relationId === "" || chosenProperty === "") return setProblem("A rollup needs a relation to read through.");
      return void writes.addRollup(data.id, name, { relationPropertyId: relationId, targetPropertyId: chosenProperty, aggregate }).then((id) => onAdded(id, false), onError);
    }
    if (type === "formula") return void writes.addFormula(data.id, name).then((id) => onAdded(id, true), onError);
    void writes.addProperty(data.id, name, type as PickableType).then((id) => onAdded(id, false), onError);
  };

  return (
    <Popover className="property-menu" label="New property" anchor={anchor} align="end" onClose={onClose}>
    <form className="fields" onSubmit={submit}>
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
        />
      </label>
      <label>
        Type
        <select
          value={type}
          onChange={(e) => {
            setType(e.target.value as NewType);
            setProblem(null);
          }}
        >
          {NEW_TYPES.map((t) => (
            <option key={t} value={t}>
              {TYPE_NAMES[t]}
            </option>
          ))}
        </select>
      </label>
      {type === "relation" ? (
        databases === null ? (
          <p className="hint">Finding databases…</p>
        ) : (
          <>
            <label>
              Links to
              <select value={target} onChange={(e) => setTarget(e.target.value)}>
                {databases.map((d) => (
                  <option key={d.id} value={d.id}>
                    {(d.title || "Untitled") + (d.id === data.id ? " (this database)" : "")}
                  </option>
                ))}
              </select>
            </label>
            <label className="check-row">
              <input type="checkbox" checked={twoWay} onChange={(e) => setTwoWay(e.target.checked)} />
              Show the links on the other database too
            </label>
            {twoWay ? (
              <label>
                Its name there
                <input value={backName} maxLength={MAX_PROPERTY_NAME_UNITS + 1} onChange={(e) => setBackName(e.target.value)} />
              </label>
            ) : null}
          </>
        )
      ) : null}
      {type === "rollup" ? (
        relations.length === 0 ? (
          <p className="hint">A rollup reads related rows: add a relation first.</p>
        ) : (
          <>
            <label>
              Through
              <select value={relationId} onChange={(e) => setRelationId(e.target.value)}>
                {relations.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Read
              <select value={chosenProperty} onChange={(e) => setTargetProperty(e.target.value)}>
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Then
              <select value={aggregate} onChange={(e) => setAggregate(e.target.value as Aggregate)}>
                {AGGREGATES.map((a) => (
                  <option key={a.aggregate} value={a.aggregate}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
          </>
        )
      ) : null}
      {problem === null ? null : (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="primary" disabled={type === "rollup" && relations.length === 0}>
          Add property
        </button>
        <button type="button" className="link" onClick={() => onClose("done")}>
          Cancel
        </button>
      </div>
    </form>
    </Popover>
  );
}

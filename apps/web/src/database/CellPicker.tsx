import type { Property } from "@workspace/schema";
import { useState } from "react";
import type { DatabaseRow, DatabaseWrites } from "../rows/databases.ts";
import type { Closing } from "../ui/Popover.tsx";
import type { Person } from "./cells.ts";
import { OptionPicker } from "./OptionPicker.tsx";
import { RelationPicker } from "./RelationPicker.tsx";
import { optionTint } from "./tints.ts";

type Props = {
  row: DatabaseRow;
  property: Property;
  people: readonly Person[];
  writes: DatabaseWrites;
  typed?: string | undefined;
  anchor: () => Element | null;
  onClose: (how: Closing) => void;
  onError: (error: unknown) => void;
};

/** Choosing a cell's value from a list: a select's options, people, or a relation's rows. */
export function CellPicker({ row, property, people, writes, typed, anchor, onClose, onError }: Props) {
  /** Choices of several not yet read back from the device's copy, so each shows at once. */
  const [quick, setQuick] = useState<ReadonlyMap<string, boolean>>(new Map());
  if (property.type === "relation") return <RelationPicker rowId={row.id} rowTitle={row.title} property={property} writes={writes} typed={typed} anchor={anchor} onClose={onClose} onError={onError} />;
  const options = "options" in property ? property.options : null;
  const choices = options === null ? people.map((p) => ({ id: p.id, name: p.name.trim() === "" ? "Someone" : p.name })) : options.map((o) => ({ id: o.id, name: o.name, tint: optionTint(options, o.id) }));
  const value = row.cells[property.id] ?? null;
  const several = property.type === "multiSelect";
  const chosen = new Set((Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === "string"));
  for (const [id, on] of quick) {
    if (on) chosen.add(id);
    else chosen.delete(id);
  }
  const run = (work: () => Promise<unknown>) => void work().catch(onError);
  const set = (to: unknown, made: readonly string[] = []) => run(() => writes.setCells(row.id, { [property.id]: to }, made.length === 0 ? {} : { [property.id]: made }));
  return (
    <OptionPicker
      label={`${property.name} of ${row.title.trim() === "" ? "Untitled" : row.title}`}
      field={`Edit ${property.name}`}
      choices={choices}
      chosen={chosen}
      several={several}
      clearable={row.unconverted[property.id] !== undefined || (!several && value !== null)}
      typed={typed}
      anchor={anchor}
      onChoose={(id) => {
        if (id === null) return set(null);
        if (!several) return id === value ? undefined : set(id);
        const on = !chosen.has(id);
        setQuick((q) => new Map(q).set(id, on));
        run(() =>
          writes.toggleOption(row.id, property.id, { id }, on).catch((error: unknown) => {
            // Not written: it shows what the cell holds again.
            setQuick((q) => new Map([...q].filter(([key]) => key !== id)));
            throw error;
          }),
        );
      }}
      {...(options === null ? {} : { onMake: (name: string) => (several ? run(() => writes.toggleOption(row.id, property.id, { name }, true)) : set(name, [name])) })}
      onClose={onClose}
    />
  );
}

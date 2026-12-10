import type { Property, View } from "@workspace/schema";
import { useEffect, useState } from "react";
import { newProperty, type DatabaseChoice, type DatabaseData } from "../rows/databases.ts";
import { sqliteRows, type FakeRows } from "../rows/testing.ts";
import type { Person } from "./cells.ts";
import { DatabaseTable } from "./DatabaseTable.tsx";
import { DatabaseView } from "./DatabaseView.tsx";
import { RowProperties } from "./RowProperties.tsx";

/** Databases for tests (M3 PR 3): rows as the server would send them, and the table reading them as the app does. */

export const PEOPLE: Person[] = [
  { id: "u_ada", name: "Ada" },
  { id: "u_lin", name: "Lin" },
];
const id = (name: string) => `p_${name.padEnd(22, "0")}`;
/** One property of each type a person edits, in this order, the select with two options. */
export const PROPS = {
  text: newProperty(id("text"), "Notes", "text"),
  number: newProperty(id("number"), "Cost", "number"),
  select: { ...newProperty(id("select"), "Status", "select"), options: [
    { id: "o_todo", name: "To do" },
    { id: "o_done", name: "Done" },
  ] } as Property,
  multi: { ...newProperty(id("multi"), "Tags", "multiSelect"), options: [{ id: "o_red", name: "Red" }] } as Property,
  date: newProperty(id("date"), "Due", "date"),
  checkbox: newProperty(id("check"), "Shipped", "checkbox"),
  person: newProperty(id("person"), "Owner", "person"),
  url: newProperty(id("url"), "Link", "url"),
} satisfies Record<string, Property>;

/**
 * A database `d_1` in `rows`, with `properties` and `count` rows named "Row 1"…, each with `cells(i)`. Written as the
 * server sends rows, so nothing is queued.
 */
export function seedDatabase(
  rows: FakeRows,
  {
    properties = Object.values(PROPS),
    count = 3,
    cells = () => ({}),
    scope = "workspace",
    views = [],
  }: { properties?: Property[]; count?: number; cells?: (i: number) => Record<string, unknown>; scope?: string; views?: Array<Omit<View, "databaseId">> } = {},
): void {
  rows.batch(() => {
    rows.put("page", { id: "d_1", workspace_id: "w_1", parent_id: null, scope, kind: "database", title: "Tasks", icon: null, sort_key: "a0000", trashed_at: null, created_by: "u_ada" });
    properties.forEach((p, i) => rows.put("database_property", { id: p.id, database_id: "d_1", workspace_id: "w_1", position: `a${String(i).padStart(3, "0")}`, property: JSON.stringify(p) }));
    views.forEach((v, i) => rows.put("database_view", { id: v.id, database_id: "d_1", workspace_id: "w_1", position: `a${String(i).padStart(3, "0")}`, view: JSON.stringify({ ...v, databaseId: "d_1" }) }));
    for (let i = 0; i < count; i++) {
      const row = `r_${String(i + 1).padStart(5, "0")}`;
      rows.put("page", { id: row, workspace_id: "w_1", parent_id: "d_1", scope, kind: "row", title: `Row ${i + 1}`, icon: null, sort_key: `a${String(i).padStart(5, "0")}`, trashed_at: null, created_by: "u_ada" });
      rows.put("row_values", { id: row, database_id: "d_1", workspace_id: "w_1", cells: JSON.stringify(cells(i)), unconverted: "{}" });
    }
  });
}

/** The table on `rows`' database `d_1`, read again on every change, as the workspace does. */
export function Table({
  rows,
  editable = true,
  opened = [],
  errors = [],
  loadDatabases,
}: {
  rows: FakeRows;
  editable?: boolean;
  opened?: string[];
  errors?: unknown[];
  loadDatabases?: () => Promise<DatabaseChoice[]>;
}) {
  const data = useDatabase(rows);
  if (data === null) return <p>Loading</p>;
  return (
    <DatabaseTable
      data={data}
      people={PEOPLE}
      editable={editable}
      writes={rows.databaseWrites}
      renameRow={(rowId, title) => rows.writes.rename(rowId, title)}
      trashRow={(rowId) => rows.writes.trash(rowId)}
      openRow={(rowId) => opened.push(rowId)}
      onError={(e) => errors.push(e)}
      {...(loadDatabases === undefined ? {} : { loadDatabases })}
    />
  );
}

/** A view to seed: a table or a board (grouped by Status) with no filters or sorts, `over` on top. */
export const view = (id: string, over: Partial<View> = {}): Omit<View, "databaseId"> => ({
  id,
  name: id,
  type: "table",
  filters: [],
  sorts: [],
  hiddenPropertyIds: [],
  ...(over.type === "board" ? { groupByPropertyId: PROPS.select.id } : {}),
  ...over,
});

/** A memory `Storage` for the view last open, or one that refuses, as private browsing may. */
export function memoryStorage(refuse = false): Pick<Storage, "getItem" | "setItem"> & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key) => {
      if (refuse) throw new Error("storage is off");
      return items.get(key) ?? null;
    },
    setItem: (key, value) => {
      if (refuse) throw new Error("storage is off");
      items.set(key, value);
    },
  };
}

/** The database `d_1` with its views, as the workspace shows it. */
export function Views({
  rows,
  editable = true,
  opened = [],
  errors = [],
  storage = memoryStorage(),
}: {
  rows: FakeRows;
  editable?: boolean;
  opened?: string[];
  errors?: unknown[];
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
}) {
  const data = useDatabase(rows);
  if (data === null) return <p>Loading</p>;
  return (
    <DatabaseView
      data={data}
      people={PEOPLE}
      editable={editable}
      writes={rows.databaseWrites}
      renameRow={(rowId, title) => rows.writes.rename(rowId, title)}
      trashRow={(rowId) => rows.writes.trash(rowId)}
      openRow={(rowId) => opened.push(rowId)}
      onError={(e) => errors.push(e)}
      loadDatabases={() => rows.databases("w_1", "workspace")}
      storage={storage}
    />
  );
}

/** A row's properties on `rows`' database `d_1`. */
export function Properties({ rows, rowId, editable = true, errors = [] }: { rows: FakeRows; rowId: string; editable?: boolean; errors?: unknown[] }) {
  const data = useDatabase(rows);
  if (data === null) return <p>Loading</p>;
  return <RowProperties rowId={rowId} data={data} people={PEOPLE} editable={editable} writes={rows.databaseWrites} onError={(e) => errors.push(e)} />;
}

function useDatabase(rows: FakeRows): DatabaseData | null {
  const [data, setData] = useState<DatabaseData | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => void rows.database("d_1").then((d) => live && setData(d));
    read();
    const off = rows.onChange(read);
    return () => {
      live = false;
      off();
    };
  }, [rows]);
  return data;
}

/** The cells of row `rowId` as the device holds them. */
export const cellsOf = (rows: FakeRows, rowId: string): Record<string, unknown> =>
  JSON.parse((rows.db.prepare("SELECT cells FROM row_values WHERE id = ?").get(rowId) as { cells: string }).cells) as Record<string, unknown>;

export { sqliteRows };

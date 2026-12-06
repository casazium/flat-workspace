import { describe, expect, it } from "vitest";
import { AppSchema } from "../powersync.ts";
import { WebSchema } from "./schema.ts";

// The browser and Node clients must describe the same local tables, or the two sets of measurements aren't comparable.
const shape = (schema: { tables: { name: string; columns: { name: string; type: unknown }[]; indexes: { name: string }[] }[] }) =>
  schema.tables.map((t) => ({ name: t.name, columns: t.columns.map((c) => [c.name, c.type]), indexes: t.indexes.map((i) => i.name) }));

describe("positive", () => {
  it("has the same tables, columns and indexes as the Node client's schema", () => {
    expect(shape(WebSchema)).toEqual(shape(AppSchema));
  });
});

describe("negative", () => {
  it("has no table the Node client lacks", () => {
    const node = new Set(AppSchema.tables.map((t) => t.name));
    expect(WebSchema.tables.filter((t) => !node.has(t.name))).toEqual([]);
  });
});

describe("edge cases", () => {
  it("keeps the view's index on the row table, which the filter + sort measurement depends on", () => {
    const rows = WebSchema.tables.find((t) => t.name === "db_row");
    expect(rows?.indexes.map((i) => i.columns.map((c) => c.name))).toEqual([["status", "priority", "due_date", "position"]]);
  });
});

import { describe, expect, it } from "vitest";
import { Property, View } from "./index.ts";

describe("Property", () => {
  it("accepts a relation with a backlink", () => {
    const parsed = Property.parse({
      id: "p1",
      name: "Tasks",
      version: 1,
      type: "relation",
      targetDatabaseId: "db2",
      backlinkPropertyId: "p9",
    });
    expect(parsed.type).toBe("relation");
  });

  it("defaults number format to plain", () => {
    const parsed = Property.parse({ id: "p2", name: "Budget", version: 0, type: "number" });
    expect(parsed).toMatchObject({ format: "plain" });
  });

  it("rejects an unknown property type", () => {
    expect(() => Property.parse({ id: "p3", name: "X", version: 0, type: "button" })).toThrow();
  });
});

describe("View", () => {
  it("fills empty filters and sorts", () => {
    const view = View.parse({ id: "v1", databaseId: "db1", name: "All", type: "table" });
    expect(view.filters).toEqual([]);
    expect(view.sorts).toEqual([]);
  });

  it("rejects view types deferred until after the beta", () => {
    expect(() => View.parse({ id: "v2", databaseId: "db1", name: "Cal", type: "calendar" })).toThrow();
  });
});

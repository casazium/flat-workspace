import { describe, expect, it } from "vitest";
import { BlockType, blockTypes, Property, PropertyType, propertyTypes, View, ViewType } from "./index.ts";

const base = { id: "p1", name: "Field", version: 1 };

describe("enums", () => {
  describe("positive", () => {
    it.each(blockTypes.map((t) => [t]))("accepts block type %s", (t) => {
      expect(BlockType.parse(t)).toBe(t);
    });

    it.each(propertyTypes.map((t) => [t]))("accepts property type %s", (t) => {
      expect(PropertyType.parse(t)).toBe(t);
    });

    it("accepts the MVP view types", () => {
      expect(ViewType.parse("table")).toBe("table");
      expect(ViewType.parse("board")).toBe("board");
    });
  });

  describe("negative", () => {
    it.each([["whiteboard"], ["Paragraph"], [""], [null], [1]])("rejects block type %j", (t) => {
      expect(BlockType.safeParse(t).success).toBe(false);
    });

    it.each([["button"], ["Text"], [undefined]])("rejects property type %j", (t) => {
      expect(PropertyType.safeParse(t).success).toBe(false);
    });

    it.each([["calendar"], ["timeline"], ["gallery"]])("rejects post-beta view type %s", (t) => {
      expect(ViewType.safeParse(t).success).toBe(false);
    });
  });
});

describe("Property", () => {
  describe("positive", () => {
    it.each([["text"], ["date"], ["checkbox"], ["person"], ["url"]])("accepts a plain %s property", (type) => {
      expect(Property.parse({ ...base, type })).toEqual({ ...base, type });
    });

    it("defaults number format to plain and keeps an explicit one", () => {
      expect(Property.parse({ ...base, type: "number" })).toMatchObject({ format: "plain" });
      expect(Property.parse({ ...base, type: "number", format: "currency" })).toMatchObject({ format: "currency" });
    });

    it("accepts select and multi-select with options, with or without colors", () => {
      const options = [{ id: "o1", name: "Done", color: "green" }, { id: "o2", name: "Todo" }];
      expect(Property.parse({ ...base, type: "select", options }).type).toBe("select");
      expect(Property.parse({ ...base, type: "multiSelect", options: [] }).type).toBe("multiSelect");
    });

    it("accepts a relation with and without a backlink", () => {
      expect(Property.parse({ ...base, type: "relation", targetDatabaseId: "db2", backlinkPropertyId: "p9" }).type).toBe(
        "relation",
      );
      expect(Property.parse({ ...base, type: "relation", targetDatabaseId: "db2" }).type).toBe("relation");
    });

    it("accepts a formula, including an empty expression being edited", () => {
      expect(Property.parse({ ...base, type: "formula", expression: "SUM(1;2)" })).toMatchObject({ expression: "SUM(1;2)" });
      expect(Property.parse({ ...base, type: "formula", expression: "" })).toMatchObject({ expression: "" });
    });

    it.each([["count"], ["sum"], ["average"], ["min"], ["max"], ["showAll"]])("accepts a rollup with %s", (aggregate) => {
      expect(
        Property.parse({ ...base, type: "rollup", relationPropertyId: "p2", targetPropertyId: "p3", aggregate }).type,
      ).toBe("rollup");
    });

    it("accepts version 0", () => {
      expect(Property.parse({ ...base, version: 0, type: "text" }).version).toBe(0);
    });
  });

  describe("negative", () => {
    it("rejects an unknown property type", () => {
      expect(Property.safeParse({ ...base, type: "button" }).success).toBe(false);
    });

    it.each([
      [{ id: "", name: "X", version: 0, type: "text" }],
      [{ id: "p", name: "", version: 0, type: "text" }],
      [{ id: "p", name: "X", version: -1, type: "text" }],
      [{ id: "p", name: "X", version: 1.5, type: "text" }],
      [{ name: "X", version: 0, type: "text" }],
      [{ id: "p", version: 0, type: "text" }],
      [{ id: "p", name: "X", type: "text" }],
    ])("rejects bad common fields: %j", (input) => {
      expect(Property.safeParse(input).success).toBe(false);
    });

    it("rejects an unknown number format", () => {
      expect(Property.safeParse({ ...base, type: "number", format: "roman" }).success).toBe(false);
    });

    it("rejects a select without options or with a nameless option", () => {
      expect(Property.safeParse({ ...base, type: "select" }).success).toBe(false);
      expect(Property.safeParse({ ...base, type: "select", options: [{ id: "o1", name: "" }] }).success).toBe(false);
    });

    it("rejects a relation without a target database", () => {
      expect(Property.safeParse({ ...base, type: "relation" }).success).toBe(false);
      expect(Property.safeParse({ ...base, type: "relation", targetDatabaseId: "" }).success).toBe(false);
    });

    it("rejects a formula without an expression", () => {
      expect(Property.safeParse({ ...base, type: "formula" }).success).toBe(false);
    });

    it("rejects a rollup with a missing link or an unknown aggregate", () => {
      expect(Property.safeParse({ ...base, type: "rollup", targetPropertyId: "p3", aggregate: "sum" }).success).toBe(false);
      expect(
        Property.safeParse({ ...base, type: "rollup", relationPropertyId: "p2", targetPropertyId: "p3", aggregate: "median" })
          .success,
      ).toBe(false);
    });

    it("rejects non-objects", () => {
      for (const input of [null, undefined, "text", 1, []]) expect(Property.safeParse(input).success).toBe(false);
    });
  });
});

describe("View", () => {
  const view = { id: "v1", databaseId: "db1", name: "All", type: "table" };

  describe("positive", () => {
    it("fills empty filters and sorts", () => {
      expect(View.parse(view)).toMatchObject({ filters: [], sorts: [] });
    });

    it("accepts filters, sorts and a board grouping", () => {
      const parsed = View.parse({
        ...view,
        type: "board",
        filters: [{ propertyId: "p1", operator: "isEmpty" }, { propertyId: "p2", operator: "equals", value: "Done" }],
        sorts: [{ propertyId: "p3", direction: "desc" }],
        groupByPropertyId: "p4",
      });
      expect(parsed.filters).toHaveLength(2);
      expect(parsed.groupByPropertyId).toBe("p4");
    });
  });

  describe("negative", () => {
    it("rejects view types deferred until after the beta", () => {
      expect(View.safeParse({ ...view, type: "calendar" }).success).toBe(false);
    });

    it("rejects an unknown filter operator or sort direction", () => {
      expect(View.safeParse({ ...view, filters: [{ propertyId: "p1", operator: "like" }] }).success).toBe(false);
      expect(View.safeParse({ ...view, sorts: [{ propertyId: "p1", direction: "up" }] }).success).toBe(false);
    });

    it("rejects missing ids and names", () => {
      expect(View.safeParse({ ...view, databaseId: "" }).success).toBe(false);
      expect(View.safeParse({ ...view, name: "" }).success).toBe(false);
      expect(View.safeParse({ ...view, id: undefined }).success).toBe(false);
    });
  });
});

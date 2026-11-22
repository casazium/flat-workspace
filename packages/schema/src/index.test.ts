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

  describe("edge cases", () => {
    it.each([[" paragraph"], ["paragraph "], ["\tparagraph\n"], ["PARAGRAPH"], ["bulletlist"], ["paragraph\u200B"]])(
      "rejects block type %j with whitespace, odd casing or invisible characters",
      (t) => {
        expect(BlockType.safeParse(t).success).toBe(false);
      },
    );

    it.each([[" text"], ["text "], ["multiselect"], ["Multi-Select"]])("rejects property type %j", (t) => {
      expect(PropertyType.safeParse(t).success).toBe(false);
    });

    it("rejects a Cyrillic lookalike of a block type", () => {
      expect(BlockType.safeParse("cod\u0435").success).toBe(false);
      expect(BlockType.safeParse("code").success).toBe(true);
    });

    it("rejects Object.prototype member names and non-string wrappers", () => {
      for (const t of ["toString", "constructor", "__proto__", ["table"], { table: true }, new String("table")]) {
        expect(ViewType.safeParse(t).success).toBe(false);
      }
    });

    it("accepts the one name shared by BlockType and ViewType in both", () => {
      expect(BlockType.parse("table")).toBe("table");
      expect(ViewType.parse("table")).toBe("table");
      expect(BlockType.safeParse("board").success).toBe(false);
    });

    it("lists exactly the MVP sets, with no duplicates", () => {
      expect(blockTypes).toHaveLength(15);
      expect(new Set(blockTypes).size).toBe(15);
      expect(propertyTypes).toHaveLength(11);
      expect(new Set(propertyTypes).size).toBe(11);
      expect(BlockType.options).toEqual([...blockTypes]);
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

    it("accepts ids and names with inner or surrounding spaces as long as they have a visible character", () => {
      expect(Property.parse({ id: " p 1 ", name: "Due date", version: 0, type: "text" })).toEqual({
        id: " p 1 ",
        name: "Due date",
        version: 0,
        type: "text",
      });
    });

    it("accepts options with distinct ids", () => {
      const options = [{ id: "o1", name: "A" }, { id: "o2", name: "B" }, { id: "o3", name: "C" }];
      expect(Property.parse({ ...base, type: "multiSelect", options })).toMatchObject({ options });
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

    it("rejects whitespace-only references and option fields", () => {
      const rollup = { ...base, type: "rollup", relationPropertyId: "p2", targetPropertyId: "p3", aggregate: "sum" };
      for (const input of [
        { ...base, type: "relation", targetDatabaseId: "   " },
        { ...base, type: "relation", targetDatabaseId: "db", backlinkPropertyId: " " },
        { ...rollup, relationPropertyId: "\t" },
        { ...rollup, targetPropertyId: " " },
        { ...base, type: "select", options: [{ id: " ", name: "A" }] },
        { ...base, type: "select", options: [{ id: "o", name: "  " }] },
      ]) {
        expect(Property.safeParse(input).success, JSON.stringify(input)).toBe(false);
      }
    });

    it("rejects a select whose options share an id", () => {
      const result = Property.safeParse({ ...base, type: "select", options: [{ id: "o1", name: "A" }, { id: "o1", name: "B" }] });
      expect(result.error?.issues.map((i) => [i.path, i.message])).toEqual([[["options", 1, "id"], 'duplicate option id "o1"']]);
    });
  });

  describe("edge cases", () => {
    it.each([[" "], ["\t"], ["\n\r"], ["\u00A0"], ["\u3000"], ["\uFEFF"], ["\u2028"]])(
      "rejects the whitespace-only id and name %j",
      (blank) => {
        expect(Property.safeParse({ ...base, id: blank, type: "text" }).success).toBe(false);
        expect(Property.safeParse({ ...base, name: blank, type: "text" }).success).toBe(false);
      },
    );

    it("accepts an id with one visible character among whitespace, without trimming it", () => {
      expect(Property.parse({ ...base, id: " \tx\n", type: "text" }).id).toBe(" \tx\n");
    });

    it("accepts a zero-width-space id, which JavaScript does not class as whitespace", () => {
      // KNOWN LIMITATION: U+200B is a format character, not \s; rejecting invisible ids would need a wider rule.
      expect(Property.parse({ ...base, id: "\u200B", type: "text" }).id).toBe("\u200B");
    });

    it("reports both the length and the non-space rule for an empty id", () => {
      expect(Property.safeParse({ ...base, id: "", type: "text" }).error?.issues.map((i) => i.message)).toEqual([
        "Too small: expected string to have >=1 characters",
        "must contain a non-space character",
      ]);
    });

    it("keeps leading and trailing whitespace in names instead of trimming", () => {
      expect(Property.parse({ ...base, name: "  Status  ", type: "text" }).name).toBe("  Status  ");
    });

    it("accepts one-character and very long Unicode ids and names", () => {
      const long = "é".repeat(100_000);
      expect(Property.parse({ id: "x", name: "🚀", version: 0, type: "text" }).name).toBe("🚀");
      expect(Property.parse({ id: long, name: "名前 ✓", version: 0, type: "text" }).id).toHaveLength(100_000);
    });

    it("accepts Number.MAX_SAFE_INTEGER as a version", () => {
      expect(Property.parse({ ...base, version: Number.MAX_SAFE_INTEGER, type: "text" }).version).toBe(9_007_199_254_740_991);
    });

    it.each([[Number.MAX_SAFE_INTEGER + 1], [2 ** 53 + 2], [1e21], [Number.MAX_VALUE], [Infinity], [NaN]])(
      "rejects the version %d, beyond the safe-integer range or not finite",
      (version) => {
        expect(Property.safeParse({ ...base, version, type: "text" }).success).toBe(false);
      },
    );

    it("accepts -0 and 1.0 as integer versions, keeping -0 as is", () => {
      expect(Object.is(Property.parse({ ...base, version: -0, type: "text" }).version, -0)).toBe(true);
      expect(Property.parse({ ...base, version: 1.0, type: "text" }).version).toBe(1);
    });

    it("rejects numeric strings, bigints and the smallest fraction above 0 as versions", () => {
      for (const version of ["1", 1n, Number.EPSILON, Number.MIN_VALUE]) {
        expect(Property.safeParse({ ...base, version, type: "text" }).success).toBe(false);
      }
    });

    it("rejects a type with whitespace or odd casing in the discriminator", () => {
      for (const type of [" text", "Text", "multiselect", ""]) expect(Property.safeParse({ ...base, type }).success).toBe(false);
    });

    it("strips unknown keys, including type-specific keys on the wrong type", () => {
      expect(Property.parse({ ...base, type: "text", extra: 1, options: [] })).toEqual({ ...base, type: "text" });
    });

    it("applies the number default for an explicit undefined but rejects null", () => {
      expect(Property.parse({ ...base, type: "number", format: undefined })).toEqual({ ...base, type: "number", format: "plain" });
      expect(Property.safeParse({ ...base, type: "number", format: null }).success).toBe(false);
      expect(Property.safeParse({ ...base, type: "number", format: "Percent" }).success).toBe(false);
    });

    it("reports every repeat of a duplicated option id, at the repeat's index", () => {
      const options = [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "a", name: "C" }, { id: "a", name: "D" }];
      expect(Property.safeParse({ ...base, type: "multiSelect", options }).error?.issues.map((i) => [i.path, i.message])).toEqual([
        [["options", 2, "id"], 'duplicate option id "a"'],
        [["options", 3, "id"], 'duplicate option id "a"'],
      ]);
    });

    it("treats option ids that differ only in case or surrounding spaces as distinct", () => {
      const options = [{ id: "o1", name: "A" }, { id: "O1", name: "B" }, { id: "o1 ", name: "C" }];
      expect(Property.parse({ ...base, type: "select", options })).toMatchObject({ options });
    });

    it("allows the same option name under different ids, and a single option", () => {
      expect(Property.safeParse({ ...base, type: "select", options: [{ id: "a", name: "X" }, { id: "b", name: "X" }] }).success).toBe(true);
      expect(Property.safeParse({ ...base, type: "select", options: [{ id: "a", name: "X" }] }).success).toBe(true);
    });

    it("rejects a duplicate that is the last of 10,000 options", () => {
      const options = Array.from({ length: 10_000 }, (_, i) => ({ id: i === 9_999 ? "o0" : `o${i}`, name: "N" }));
      expect(Property.safeParse({ ...base, type: "select", options }).error?.issues[0]?.path).toEqual(["options", 9_999, "id"]);
    });

    it("accepts an empty option color but rejects an empty option id", () => {
      expect(Property.parse({ ...base, type: "select", options: [{ id: "o", name: "A", color: "" }] })).toMatchObject({
        options: [{ id: "o", name: "A", color: "" }],
      });
      expect(Property.safeParse({ ...base, type: "select", options: [{ id: "", name: "A" }] }).success).toBe(false);
    });

    it("accepts 10,000 options and rejects the list if only the last one is bad", () => {
      const options = Array.from({ length: 10_000 }, (_, i) => ({ id: `o${i}`, name: `N${i}` }));
      expect(Property.parse({ ...base, type: "multiSelect", options }).type).toBe("multiSelect");
      const bad = [...options.slice(0, -1), { id: "last", name: "" }];
      const result = Property.safeParse({ ...base, type: "multiSelect", options: bad });
      expect(result.error?.issues[0]?.path).toEqual(["options", 9_999, "name"]);
    });

    it("returns copies, not the caller's option objects", () => {
      const options = [{ id: "o", name: "A" }];
      const parsed = Property.parse({ ...base, type: "select", options });
      if (parsed.type !== "select") throw new Error(`expected select, got ${parsed.type}`);
      expect(parsed.options).toEqual(options);
      expect(parsed.options).not.toBe(options);
      expect(parsed.options[0]).not.toBe(options[0]);
    });

    it("accepts self-references a server would have to catch", () => {
      expect(Property.parse({ ...base, type: "relation", targetDatabaseId: "db", backlinkPropertyId: base.id }).type).toBe("relation");
      expect(
        Property.parse({ ...base, type: "rollup", relationPropertyId: "p1", targetPropertyId: "p1", aggregate: "sum" }).type,
      ).toBe("rollup");
    });

    it("rejects an empty backlink id but accepts an explicit undefined", () => {
      expect(Property.safeParse({ ...base, type: "relation", targetDatabaseId: "db", backlinkPropertyId: "" }).success).toBe(false);
      expect(Property.safeParse({ ...base, type: "relation", targetDatabaseId: "db", backlinkPropertyId: undefined }).success).toBe(true);
    });

    it("accepts a whitespace-only or very long formula expression verbatim", () => {
      expect(Property.parse({ ...base, type: "formula", expression: " \n\t" })).toMatchObject({ expression: " \n\t" });
      const long = "1+".repeat(50_000) + "1";
      expect(Property.parse({ ...base, type: "formula", expression: long })).toMatchObject({ expression: long });
    });
  });
});

describe("View", () => {
  const view = { id: "v1", databaseId: "db1", name: "All", type: "table" };

  describe("positive", () => {
    it("fills empty filters and sorts", () => {
      expect(View.parse(view)).toMatchObject({ filters: [], sorts: [] });
    });

    it("allows a table with or without a grouping property", () => {
      expect(View.parse(view).groupByPropertyId).toBeUndefined();
      expect(View.parse({ ...view, groupByPropertyId: "p4" }).groupByPropertyId).toBe("p4");
    });

    it("accepts a board that names its grouping property", () => {
      expect(View.parse({ ...view, type: "board", groupByPropertyId: "p4" })).toEqual({
        ...view,
        type: "board",
        filters: [],
        sorts: [],
        groupByPropertyId: "p4",
      });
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

    it("rejects a board view without a grouping property", () => {
      expect(View.safeParse({ ...view, type: "board" }).error?.issues.map((i) => [i.path, i.message])).toEqual([
        [["groupByPropertyId"], "a board view needs groupByPropertyId"],
      ]);
    });

    it("rejects whitespace-only view ids and names", () => {
      expect(View.safeParse({ ...view, id: " " }).success).toBe(false);
      expect(View.safeParse({ ...view, databaseId: "\n" }).success).toBe(false);
      expect(View.safeParse({ ...view, name: "\u00A0" }).success).toBe(false);
    });

    it("rejects missing ids and names", () => {
      expect(View.safeParse({ ...view, databaseId: "" }).success).toBe(false);
      expect(View.safeParse({ ...view, name: "" }).success).toBe(false);
      expect(View.safeParse({ ...view, id: undefined }).success).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("gives each parse its own default arrays, so mutating one result leaves no state behind", () => {
      const first = View.parse(view);
      first.filters.push({ propertyId: "p", operator: "isEmpty" });
      first.sorts.push({ propertyId: "p", direction: "asc" });
      expect(View.parse(view)).toEqual({ ...view, filters: [], sorts: [] });
    });

    it("rejects null filters and sorts, since the default only covers undefined", () => {
      expect(View.safeParse({ ...view, filters: null }).success).toBe(false);
      expect(View.safeParse({ ...view, sorts: null }).success).toBe(false);
      expect(View.parse({ ...view, filters: undefined, sorts: undefined })).toMatchObject({ filters: [], sorts: [] });
    });

    it("rejects a board whose grouping is explicitly undefined", () => {
      expect(View.safeParse({ ...view, type: "board", groupByPropertyId: undefined }).success).toBe(false);
    });

    it("rejects an empty or whitespace-only grouping id on a board and on a table", () => {
      for (const type of ["board", "table"]) {
        expect(View.safeParse({ ...view, type, groupByPropertyId: "" }).success).toBe(false);
        expect(View.safeParse({ ...view, type, groupByPropertyId: " " }).success).toBe(false);
      }
    });

    it("reports a missing board grouping together with other field errors", () => {
      expect(View.safeParse({ ...view, type: "board", name: " " }).error?.issues.map((i) => i.path)).toEqual([
        ["name"],
        ["groupByPropertyId"],
      ]);
    });

    it("rejects whitespace-only ids in filters and sorts", () => {
      expect(View.safeParse({ ...view, filters: [{ propertyId: " ", operator: "isEmpty" }] }).success).toBe(false);
      expect(View.safeParse({ ...view, sorts: [{ propertyId: "\t", direction: "asc" }] }).success).toBe(false);
    });

    it("keeps any filter value, including null, objects and a value on isEmpty", () => {
      const filters = [
        { propertyId: "p", operator: "isEmpty", value: "ignored" },
        { propertyId: "p", operator: "equals", value: null },
        { propertyId: "p", operator: "greaterThan", value: { n: 1 } },
      ];
      expect(View.parse({ ...view, filters }).filters).toEqual(filters);
    });

    it("accepts a filter with an explicit undefined value", () => {
      expect(View.parse({ ...view, filters: [{ propertyId: "p", operator: "isNotEmpty", value: undefined }] }).filters).toEqual([
        { propertyId: "p", operator: "isNotEmpty", value: undefined },
      ]);
    });

    it("accepts duplicate and contradictory sorts on one property", () => {
      const sorts = [
        { propertyId: "p", direction: "asc" },
        { propertyId: "p", direction: "desc" },
      ];
      expect(View.parse({ ...view, sorts }).sorts).toEqual(sorts);
    });

    it("rejects operator and direction with odd casing or whitespace", () => {
      expect(View.safeParse({ ...view, filters: [{ propertyId: "p", operator: "Equals" }] }).success).toBe(false);
      expect(View.safeParse({ ...view, filters: [{ propertyId: "p", operator: "equals " }] }).success).toBe(false);
      expect(View.safeParse({ ...view, sorts: [{ propertyId: "p", direction: "ASC" }] }).success).toBe(false);
    });

    it("rejects a view if one of 1,000 filters has an empty property id, reporting its index", () => {
      const filters = Array.from({ length: 1000 }, (_, i) => ({ propertyId: i === 999 ? "" : `p${i}`, operator: "isEmpty" }));
      expect(View.safeParse({ ...view, filters }).error?.issues[0]?.path).toEqual(["filters", 999, "propertyId"]);
    });
  });
});

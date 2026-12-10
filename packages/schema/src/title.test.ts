import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PropertyId } from "./index.ts";
import { formulaReferences, TITLE_NAME, titlePropertyId } from "./title.ts";

describe("positive", () => {
  it("lists a database's properties for its formulas, deleted ones too, and its rows' names last", () => {
    const refs = formulaReferences("d_1", [
      { id: "p_a", name: "A", deletedAt: null },
      { id: "p_b", name: "B", deletedAt: "2026-12-10T00:00:00.000Z" },
    ]);
    expect(refs).toEqual([
      { id: "p_a", name: "A", state: "live" },
      { id: "p_b", name: "B", state: "deleted" },
      { id: titlePropertyId("d_1"), name: TITLE_NAME, state: "live" },
    ]);
  });

  it("derives a property id from a database id, the same every time", () => {
    const id = titlePropertyId("p_O-6O9zsmT9NMlXeV");
    expect(PropertyId.safeParse(id).success).toBe(true);
    expect(id).toHaveLength(24);
    expect(titlePropertyId("p_O-6O9zsmT9NMlXeV")).toBe(id);
  });

  it("is pinned: other devices and the server derive these exact ids", () => {
    // Changing the hash would orphan every stored rollup of titles; these values must never change.
    expect([titlePropertyId("d_1"), titlePropertyId("p_O-6O9zsmT9NMlXeV"), titlePropertyId("é")]).toEqual(["p_Uo8fKj8ejTyOJFsi72P37g", "p__NEgdMCp32z3YtbQkS190w", "p_YKJGGtJPb0wcQHYFAFUO2A"]);
  });
});

describe("negative", () => {
  it("can't list a formula's references without its database", () => {
    expect(() => formulaReferences("", [])).toThrow(RangeError);
  });

  it("refuses an empty database id", () => {
    expect(() => titlePropertyId("")).toThrow(RangeError);
  });
});

describe("edge cases", () => {
  it("lists only the rows' names for a database with no properties", () => {
    expect(formulaReferences("d_2", [])).toEqual([{ id: titlePropertyId("d_2"), name: "Name", state: "live" }]);
  });

  it("gives distinct ids to ten thousand near-identical database ids", () => {
    const ids = new Set(Array.from({ length: 10_000 }, (_, i) => titlePropertyId(`p_${String(i).padStart(16, "0")}`)));
    expect(ids.size).toBe(10_000);
  });

  it("takes one-character, very long and non-ASCII ids, and gives each a property id's shape", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 2000, unit: "binary" }), (databaseId) => PropertyId.safeParse(titlePropertyId(databaseId)).success),
      { numRuns: 500 },
    );
    expect(titlePropertyId("a")).not.toBe(titlePropertyId("b"));
    expect(titlePropertyId("ab")).not.toBe(titlePropertyId("ba"));
  });
});

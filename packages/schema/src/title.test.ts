import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PropertyId } from "./index.ts";
import { titlePropertyId } from "./title.ts";

describe("positive", () => {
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
  it("refuses an empty database id", () => {
    expect(() => titlePropertyId("")).toThrow(RangeError);
  });
});

describe("edge cases", () => {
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

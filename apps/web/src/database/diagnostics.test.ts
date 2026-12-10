import { describe, expect, it } from "vitest";
import { messageOf, MESSAGES } from "./diagnostics.ts";
import { applyFix, checkFormula } from "./FormulaEditor.tsx";

/** Formula problems in words (M3 PR 5b), and the editor's check of typed text against a database's references. */
const REFS = [
  { id: "p_cost00000000000000000000", name: "Cost", state: "live" as const },
  { id: "p_price0000000000000000000", name: "Price", state: "live" as const },
  { id: "p_price1111111111111111111", name: "price", state: "live" as const },
  { id: "p_gone00000000000000000000", name: "Gone", state: "deleted" as const },
];
const nameOf = (id: string) => REFS.find((r) => r.id === id)?.name ?? id;

describe("positive", () => {
  it("says every code in words, filling in its parameters", () => {
    for (const [code, say] of Object.entries(MESSAGES)) expect(say({}, nameOf), code).toMatch(/^\S.*[.?]$/);
    expect(messageOf("arity", { name: "IF", min: 1, max: 3, got: 4 })).toBe("IF takes 1 to 3 arguments, not 4.");
    expect(messageOf("arity", { name: "TODAY", min: 0, max: 0, got: 1 })).toBe("TODAY takes 0 arguments, not 1.");
    expect(messageOf("arity", { name: "ABS", min: 1, max: 1, got: 2 })).toBe("ABS takes 1 argument, not 2.");
    expect(messageOf("arity", { name: "SUM", min: 1, max: 255, got: 0 })).toBe("SUM takes at least 1 argument, not 0.");
    expect(messageOf("arity", { name: "CHOOSE", min: 2, max: 255, got: 1 })).toBe("CHOOSE takes at least 2 arguments, not 1.");
    expect(messageOf("nesting-too-deep", { limit: 64 })).toBe("Formulas can nest at most 64 levels deep.");
  });

  it("checks typed text into its stored form, resolving names and taking commas as separators", () => {
    expect(checkFormula("IF([Cost] > 1, [cost], 0)", REFS, "", nameOf)).toEqual({ source: "IF([#p_cost00000000000000000000] > 1; [#p_cost00000000000000000000]; 0)", shown: [] });
    expect(checkFormula("", REFS, "", nameOf)).toEqual({ source: "", shown: [] });
  });
});

describe("negative", () => {
  it("names the candidates of an ambiguous name, and refuses a deleted property's name", () => {
    const ambiguous = checkFormula("[PRICE]", REFS, "", nameOf);
    expect(ambiguous.source).toBeNull();
    expect(ambiguous.shown[0]!.message).toBe("More than one property is called [PRICE]: Price, price. Rename one, or pick one by its id.");
    expect(checkFormula("[Gone]", REFS, "", nameOf).shown[0]!.message).toBe("No property is called [Gone].");
    // An id no reference list holds can't be typed in.
    expect(checkFormula("[#p_other0000000000000000000]", REFS, "", nameOf).shown[0]!.message).toBe("This refers to a property this database doesn't have.");
  });

  it("refuses a formula whose stored form the server would refuse, even when its parts parse", () => {
    const result = checkFormula("NOPE(1)", REFS, "", nameOf);
    expect(result.source).toBeNull();
    expect(result.shown).toEqual([{ severity: "error", message: "There's no function called NOPE.", start: 0, end: 7, fixes: [] }]);
  });
});

describe("edge cases", () => {
  it("keeps a deleted property referred to by id, and one the previous source referred to", () => {
    expect(checkFormula("[#p_gone00000000000000000000] + 1", REFS, "", nameOf).source).toBe("[#p_gone00000000000000000000] + 1");
    expect(checkFormula("[#p_other0000000000000000000]", REFS, "[#p_other0000000000000000000]", nameOf).source).toBe("[#p_other0000000000000000000]");
  });

  it("reports [Name] as ambiguous when a property shares the rows' name", () => {
    const refs = [{ id: "p_name00000000000000000000", name: "Name", state: "live" as const }, { id: "p_title0000000000000000000", name: "Name", state: "live" as const }];
    const result = checkFormula("[Name]", refs, "", (id) => id);
    expect(result.source).toBeNull();
    expect(result.shown[0]!.message).toBe("More than one property is called [Name]: p_name00000000000000000000, p_title0000000000000000000. Rename one, or pick one by its id.");
  });

  it("falls back to an id with no name, and to empty parameters", () => {
    expect(messageOf("ambiguous-name", { name: "X", candidates: "p_unknown,," }, nameOf)).toBe("More than one property is called [X]: p_unknown. Rename one, or pick one by its id.");
    expect(messageOf("ambiguous-name", { name: "X" })).toBe("More than one property is called [X]. Rename one, or pick one by its id.");
    expect(messageOf("unresolved-name")).toBe("No property is called [].");
    expect(messageOf("arity", { name: "IF" })).toBe("This function takes a different number of arguments.");
  });

  it("applies a fix's edits from the last, so earlier offsets stay right", () => {
    expect(applyFix("a,b,c", [{ start: 1, end: 2, text: "; " }, { start: 3, end: 4, text: "; " }])).toBe("a; b; c");
    expect(applyFix("x", [])).toBe("x");
    expect(applyFix("", [{ start: 0, end: 0, text: "[Cost]" }])).toBe("[Cost]");
  });
});

import { describe, expect, it } from "vitest";
import { fold, matching } from "./choices.ts";

const of = (...names: string[]) => names.map((name) => ({ id: name, name }));
const found = (names: string[], search: string) => matching(of(...names), search).found.map((c) => c.name);

describe("positive", () => {
  it("lists the exact name first, then names that start with it, then words, then the inside of words", () => {
    expect(found(["Undone", "Not done", "Done later", "Done", "Open"], "done")).toEqual(["Done", "Done later", "Not done", "Undone"]);
    expect(matching(of("Not done"), "done").sure).toBe(true);
  });
  it("ignores case and accents", () => {
    expect(fold("Éclair")).toBe("eclair");
    expect(found(["Éclair", "Zeta"], "ECL")).toEqual(["Éclair"]);
  });
});

describe("negative", () => {
  it("finds nothing for a name none has, and isn't sure", () => {
    expect(matching(of("Done"), "zzz")).toEqual({ found: [], sure: false });
  });
  it("isn't sure of a name that only has the text inside a word", () => {
    expect(matching(of("Done"), "one")).toEqual({ found: of("Done"), sure: false });
  });
});

describe("edge cases", () => {
  it("lists everything, unsure, for no search or only spaces, without changing the list it was given", () => {
    const all = of("B", "A");
    expect(matching(all, "  ")).toEqual({ found: all, sure: false });
    expect(matching(all, "a").found).toEqual(of("A"));
    expect(all.map((c) => c.name)).toEqual(["B", "A"]);
    expect(matching([], "a")).toEqual({ found: [], sure: false });
  });
  it("keeps equal matches in their own order, and matches punctuation and other scripts", () => {
    expect(found(["Red wine", "Red apple"], "red")).toEqual(["Red wine", "Red apple"]);
    expect(found(["A (b)", "C"], "(b)")).toEqual(["A (b)"]);
    expect(found(["東京", "京都"], "京")).toEqual(["京都", "東京"]);
  });
});

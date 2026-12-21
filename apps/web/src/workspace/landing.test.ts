import { describe, expect, it } from "vitest";
import { landingPage, without } from "./landing.ts";
import { page } from "./testing.ts";

/** Which page the workspace opens on (decision 0124). */
const A = page({ id: "p_a", title: "Alpha", sortKey: "a1" });
const KID = page({ id: "p_kid", title: "Kid", parentId: "p_a", sortKey: "a0" });
const B = page({ id: "p_b", title: "Beta", sortKey: "a2" });
const MINE = page({ id: "p_mine", title: "Mine", sortKey: "a0" });

describe("positive", () => {
  it("opens the page opened last, in the workspace or Private", () => {
    expect(landingPage(["p_b", "p_a"], [A, B], [MINE], true)).toBe("p_b");
    expect(landingPage(["p_mine", "p_a"], [A, B], [MINE], true)).toBe("p_mine");
  });

  it("opens the first page of the list where none was opened here: a top one, not a page inside another that sorts before it", () => {
    expect(landingPage([], [KID, A, B], [MINE], true)).toBe("p_a");
  });

  it("leaves out a page moved to the trash and everything under it, at any depth", () => {
    const deep = page({ id: "p_deep", title: "Deep", parentId: "p_kid" });
    expect(without([A, KID, deep, B], "p_a").map((p) => p.id)).toEqual(["p_b"]);
  });
});

describe("negative", () => {
  it("skips pages no longer listed, rows among them", () => {
    expect(landingPage(["p_gone", "r_1", "p_b"], [A, B], [], true)).toBe("p_b");
  });

  it("opens nothing where there is no page", () => {
    expect(landingPage(["p_gone"], [], [], true)).toBeNull();
  });
});

describe("edge cases", () => {
  it("waits for every page before choosing the first, but not for the one opened last", () => {
    expect(landingPage([], [B], [], false)).toBeNull();
    expect(landingPage(["p_b"], [B], [], false)).toBe("p_b");
  });

  it("opens the first Private page where the workspace has none", () => {
    expect(landingPage([], [], [MINE], true)).toBe("p_mine");
  });

  it("takes nothing out without a trashed page, and ends on pages that are each inside the other", () => {
    const one = page({ id: "p_1", parentId: "p_2" });
    const two = page({ id: "p_2", parentId: "p_1" });
    expect(without([A, B], null)).toEqual([A, B]);
    expect(without([one, two, B], "p_b").map((p) => p.id)).toEqual(["p_1", "p_2"]);
  });
});

import { describe, expect, it } from "vitest";
import * as search from "./index.ts";

describe("positive", () => {
  it("exports the word rules and the snippet maker", () => {
    expect(typeof search.parseQuery).toBe("function");
    expect(typeof search.snippet).toBe("function");
    expect(search.WORD_RULES).toBeGreaterThan(0);
  });
});

describe("negative", () => {
  it("exports nothing private", () => {
    expect("fold" in search).toBe(false);
  });
});

describe("edge cases", () => {
  it("keeps a query's limits within what Postgres takes", () => {
    expect(search.MAX_WORD * 4).toBeLessThanOrEqual(2046);
  });
});

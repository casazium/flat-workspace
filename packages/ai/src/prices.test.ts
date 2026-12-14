import { describe, expect, it } from "vitest";
import { CLAUDE_MODELS, costOf, FALLBACKS, managedCharge, OVERHEAD_TOKENS, PRICES, PRICES_AS_OF, reachable, worstCase } from "./prices.ts";

const usage = (model: string, input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({ model, input, output, cacheRead, cacheWrite });

describe("positive", () => {
  it("every model an admin can choose, and every model a fallback reaches, has a price", () => {
    for (const model of CLAUDE_MODELS) for (const name of reachable(model)) expect(PRICES[name], name).toBeDefined();
    expect(PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("prices Opus 5.5 at $4 in and $20 out per million, exactly", () => {
    expect(costOf([usage("claude-opus-5-5", 1_000_000, 0)])).toBe(4_000_000);
    expect(costOf([usage("claude-opus-5-5", 0, 1_000_000)])).toBe(20_000_000);
    expect(costOf([usage("claude-opus-5-5", 0, 0, 1_000_000, 0)])).toBe(200_000);
    expect(costOf([usage("claude-opus-5-5", 0, 0, 0, 1_000_000)])).toBe(5_000_000);
  });

  it("a typical inline request costs about a cent on Opus 5.5", () => {
    // 1,500 in and 300 out plus some thinking: the plan's estimate.
    expect(costOf([usage("claude-opus-5-5", 1_500, 600)])).toBe(18_000);
  });

  it("adds each model that ran", () => {
    expect(costOf([usage("claude-opus-5-5", 1_000, 100), usage("claude-opus-4-8", 1_000, 100)])).toBe(6_000 + 7_500);
  });

  it("reserves for a model and its fallback both, since a request that falls back pays for each", () => {
    // Opus 5.5: 2,000 + 512 tokens in at $5 (its cache write), 4,000 out at $20; then Opus 4.8 reads it all again at
    // $6.25 and may write its own 4,000 at $25.
    const tokens = 2_000 + OVERHEAD_TOKENS;
    expect(worstCase("claude-opus-5-5", 2_000, 4_000)).toBe(Math.ceil((tokens * 5_000 + 4_000 * 20_000 + tokens * 6_250 + 4_000 * 25_000) / 1_000));
    expect(reachable("claude-opus-5-5")).toEqual(["claude-opus-5-5", "claude-opus-4-8"]);
    expect(reachable("claude-haiku-5-5")).toEqual(["claude-haiku-5-5"]);
  });

  it("adds 10% for managed AI", () => {
    expect(managedCharge(1_000)).toBe(1_100);
  });
});

describe("negative", () => {
  it("a model without a price has no cost and no worst case", () => {
    expect(costOf([usage("gpt-unknown", 10, 10)])).toBeNull();
    expect(costOf([usage("claude-opus-5-5", 10, 10), usage("mystery", 1, 1)])).toBeNull();
    expect(worstCase("llama-local", 100, 100)).toBeNull();
  });

  it("a fallback is never one the provider wouldn't accept", () => {
    expect(FALLBACKS["claude-opus-5-5"]).toBe("claude-opus-4-8");
    expect(FALLBACKS["claude-sonnet-5-5"]).toBe("claude-sonnet-5");
    expect(FALLBACKS["claude-haiku-5-5"]).toBeNull();
  });
});

describe("edge cases", () => {
  it("Haiku 5.5 costs more above 100,000 prompt tokens, cache included", () => {
    expect(costOf([usage("claude-haiku-5-5", 100_000, 0)])).toBe(10_000);
    expect(costOf([usage("claude-haiku-5-5", 100_001, 0)])).toBe(Math.ceil((100_001 * 500) / 1_000));
    expect(costOf([usage("claude-haiku-5-5", 60_000, 0, 40_001)])).toBe(Math.ceil((60_000 * 500 + 40_001 * 50) / 1_000));
    // The worst case takes the tier the estimate falls in.
    expect(worstCase("claude-haiku-5-5", 100_000 - OVERHEAD_TOKENS, 0)).toBe(Math.ceil((100_000 * 125) / 1_000));
    expect(worstCase("claude-haiku-5-5", 100_001 - OVERHEAD_TOKENS, 0)).toBe(Math.ceil((100_001 * 625) / 1_000));
  });

  it("rounds a fraction of a millionth up, once", () => {
    expect(costOf([usage("claude-haiku-5-5", 1, 0)])).toBe(1);
    expect(costOf([usage("claude-haiku-5-5", 10, 0)])).toBe(1);
    expect(costOf([usage("claude-haiku-5-5", 11, 0)])).toBe(2);
    expect(managedCharge(1)).toBe(2);
    expect(managedCharge(0)).toBe(0);
  });

  it("nothing used costs nothing, and the worst case of nothing is the overhead", () => {
    expect(costOf([])).toBe(0);
    expect(costOf([usage("claude-opus-5-5", 0, 0)])).toBe(0);
    expect(worstCase("claude-haiku-5-5", 0, 0)).toBe(Math.ceil((OVERHEAD_TOKENS * 125) / 1_000));
  });

  it("a worst case is never less than what the same tokens cost", () => {
    for (const model of CLAUDE_MODELS) {
      for (const [bytes, out] of [
        [0, 1],
        [1_500, 4_000],
        [99_000, 4_000],
        [500_000, 8_000],
      ] as const) {
        const worst = worstCase(model, bytes, out)!;
        // A fallback's usage is the declined model's and its own together, each at most the whole reply limit.
        expect(worst).toBeGreaterThanOrEqual(costOf(reachable(model).map((name) => usage(name, bytes + OVERHEAD_TOKENS, out)))!);
      }
    }
  });
});

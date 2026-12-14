import type { ModelUsage } from "./types.ts";

/**
 * What each model costs (docs/design/m6-ai-mcp.md, "Metering and caps"). Prices are in billionths of a dollar per
 * token, which is the same number as thousandths of a dollar per million tokens: $4 per million is 4,000. Whole
 * numbers keep every sum exact; a cost is rounded up to a millionth of a dollar only once, at the end.
 *
 * Anthropic's list prices as of PRICES_AS_OF. Cache writes are the five-minute kind, 1.25 times input; nothing here
 * asks for the hour-long kind. Where only a multiplier is published, cache reads are a tenth of input. Changing a
 * price means a new date here and a line in decision 0077: rows already recorded keep the cost they were given.
 */
export const PRICES_AS_OF = "2026-11-03";

export type Price = { readonly input: number; readonly output: number; readonly cacheRead: number; readonly cacheWrite: number };
/** A model's prices, cheapest tier first: a tier applies up to `upTo` tokens of prompt (input, cache reads and writes). */
export type ModelPrice = { readonly tiers: ReadonlyArray<{ readonly upTo: number | null; readonly price: Price }> };

const flat = (input: number, output: number, cacheRead: number): ModelPrice => ({ tiers: [{ upTo: null, price: { input, output, cacheRead, cacheWrite: input * 1.25 } }] });

export const PRICES: Readonly<Record<string, ModelPrice>> = {
  "claude-opus-5-5": flat(4_000, 20_000, 200),
  "claude-sonnet-5-5": flat(2_000, 10_000, 100),
  "claude-haiku-5-5": {
    tiers: [
      { upTo: 100_000, price: { input: 100, output: 500, cacheRead: 10, cacheWrite: 125 } },
      { upTo: null, price: { input: 500, output: 2_500, cacheRead: 50, cacheWrite: 625 } },
    ],
  },
  // Reached only as server-side fallbacks for safety refusals (FALLBACKS).
  "claude-opus-4-8": flat(5_000, 25_000, 500),
  "claude-sonnet-5": flat(2_000, 10_000, 200),
};

/** The Claude models an admin may choose, the default first. */
export const CLAUDE_MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] as const;
export type ClaudeModel = (typeof CLAUDE_MODELS)[number];

/**
 * The model the provider moves a refused request to, named rather than left to the provider's choice so its price is
 * known before the request is sent. Haiku 5.5 has no server-side fallback.
 */
export const FALLBACKS: Readonly<Record<ClaudeModel, string | null>> = {
  "claude-opus-5-5": "claude-opus-4-8",
  "claude-sonnet-5-5": "claude-sonnet-5",
  "claude-haiku-5-5": null,
};

/** The models a request to `model` could be served by: itself and its fallback. */
export function reachable(model: string): string[] {
  const fallback = (FALLBACKS as Record<string, string | null | undefined>)[model];
  return typeof fallback === "string" ? [model, fallback] : [model];
}

function priceAt(model: ModelPrice, promptTokens: number): Price {
  return (model.tiers.find((tier) => tier.upTo === null || promptTokens <= tier.upTo) ?? model.tiers[model.tiers.length - 1]!).price;
}

/** Billionths of a dollar for one model's usage, or null for a model without a price. */
function nanosOf(usage: ModelUsage): number | null {
  const model = PRICES[usage.model];
  if (model === undefined) return null;
  const price = priceAt(model, usage.input + usage.cacheRead + usage.cacheWrite);
  return usage.input * price.input + usage.output * price.output + usage.cacheRead * price.cacheRead + usage.cacheWrite * price.cacheWrite;
}

/** What the usage cost at list prices, in millionths of a dollar, rounded up; null if any model in it has no price. */
export function costOf(usage: readonly ModelUsage[]): number | null {
  let nanos = 0;
  for (const one of usage) {
    const n = nanosOf(one);
    if (n === null) return null;
    nanos += n;
  }
  return Math.ceil(nanos / 1_000);
}

/** Tokens added to every estimate for what the provider wraps around the text (roles, the system prompt's framing). */
export const OVERHEAD_TOKENS = 512;

/**
 * The most a request could cost, in millionths of a dollar, before it is sent: the input counted as one token per byte
 * of UTF-8 (a token is never less than a byte of text), plus the whole reply limit, input priced at the dearer of input
 * and a cache write, summed over every model the request could reach. A model that declines is billed for what it
 * wrote, and its fallback reads the prompt again and gets the whole reply limit of its own, so a request that falls
 * back costs both. Null when a reachable model has no price, which only happens for a workspace's own key or endpoint.
 */
export function worstCase(model: string, inputBytes: number, maxTokens: number): number | null {
  const tokens = inputBytes + OVERHEAD_TOKENS;
  let worst = 0;
  for (const name of reachable(model)) {
    const prices = PRICES[name];
    if (prices === undefined) return null;
    // The tier for the estimate is the dearest the real count could reach, since the real count is no larger.
    const price = priceAt(prices, tokens);
    worst += tokens * Math.max(price.input, price.cacheWrite) + maxTokens * price.output;
  }
  return Math.ceil(worst / 1_000);
}

/** What a managed workspace is charged: the provider's price plus 10%, rounded up. */
export function managedCharge(costMicros: number): number {
  return Math.ceil((costMicros * 11) / 10);
}

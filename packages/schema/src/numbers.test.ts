import { afterEach, describe, expect, it, vi } from "vitest";
import { numberStyle, ownLocale, styleNamed } from "./numbers.ts";

/** How numbers are written for a person (decision 0169). Some locales part thousands with spaces that don't break. */
const spaced = (text: string) => text.replace(/[\u00a0\u202f]/g, "_");
afterEach(() => void vi.restoreAllMocks());

describe("positive", () => {
  it.each([
    ["en-US", "5,628,000", "1,250.5", "12.5%", "1,250.50"],
    ["de-DE", "5.628.000", "1.250,5", "12,5_%", "1.250,50"],
    ["fr-FR", "5_628_000", "1_250,5", "12,5_%", "1_250,50"],
    ["en-IN", "56,28,000", "1,250.5", "12.5%", "1,250.50"],
  ])("writes numbers as people do in %s: whole, with decimals, as a percentage and as an amount", (locale, whole, decimals, percent, amount) => {
    const { cell } = numberStyle(locale);
    expect([cell(5_628_000), cell(1250.5, "plain"), cell(0.125, "percent"), cell(1250.5, "currency")].map(spaced)).toEqual([whole, decimals, percent, amount]);
  });

  it("shortens an average that goes on for ever, and leaves one that doesn't", () => {
    const { average } = numberStyle("en-US");
    expect([average(5_628_000 / 99), average(30), average(5.5), average(1 / 3, "percent"), average(10 / 3, "currency")]).toEqual(["56,848.48", "30", "5.5", "33.33%", "3.33"]);
  });

  it("names this browser's own style, which gives the same numbers when named back", () => {
    expect(styleNamed(ownLocale())!.cell(1_234_567.891)).toBe(numberStyle().cell(1_234_567.891));
  });
});

describe("negative", () => {
  it.each([[undefined], [null], [5], [["en-US"]], [""], [" "], ["en_US"], ["not a locale"], ["en-US,de-DE"], ["zz-ZZ"], ["é"], [`en-${"x".repeat(60)}`], [`en-US-x-${"abcdefgh-".repeat(20)}a`]])("has no style for %j, rather than a guess", (named) => {
    expect(styleNamed(named)).toBeNull();
  });
});

describe("edge cases", () => {
  it("keeps every digit of a number given as text, past what a number holds", () => {
    expect(numberStyle("en-US").cell("90071992547409931.25")).toBe("90,071,992,547,409,931.25");
  });

  it("writes nothing, less than nothing, a rest of adding decimals, and very small averages", () => {
    const { cell, average } = numberStyle("en-US");
    expect([cell(0), cell(-1250.5), cell(0.1 + 0.2), average(0), average(0.001234), average(-0.001234), average(999.999)]).toEqual(["0", "-1,250.5", "0.3", "0", "0.00123", "-0.00123", "1,000"]);
  });

  it("carries the digits a person chose along with their language", () => {
    const real = Intl.NumberFormat.prototype.resolvedOptions;
    vi.spyOn(Intl.NumberFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.NumberFormat) {
      return { ...real.call(this), locale: "ar-EG", numberingSystem: "latn" };
    });
    expect(ownLocale()).toBe("ar-EG-u-nu-latn");
    vi.restoreAllMocks();
    expect(styleNamed("ar-EG-u-nu-latn")!.cell(1234)).toBe("1,234");
    expect(styleNamed("ar-EG-u-nu-arab")!.cell(1234)).toBe("١٬٢٣٤");
  });

  it("takes a language alone, in any letter case", () => {
    expect([styleNamed("de")!.cell(1234567), styleNamed("DE-de")!.cell(1234567)]).toEqual(["1.234.567", "1.234.567"]);
  });
});

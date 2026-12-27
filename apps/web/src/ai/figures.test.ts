import { describe, expect, it } from "vitest";
import { knownFigures, learnFigures, restyled } from "./figures.ts";

/** Putting a figure chat was given back as the table writes it (decision 0169). `_` stands for a thin space. */
const thin = (text: string) => text.replaceAll("_", "\u202f");
const given = (written: string[], point = ".") => {
  const known = knownFigures(point);
  learnFigures(known, written);
  return (text: string) => restyled(thin(text), known);
};

describe("positive", () => {
  it.each([["\u00a0"], ["\u2009"], ["\u202f"]])("puts back a figure parted by the space %j, wherever it stands", (space) => {
    const put = given(["5,628,000", "56,848.48"]);
    const figure = ["5", "628", "000"].join(space);
    expect(put(`**${figure}** in all, $${figure}, or (${figure}).`)).toBe("**5,628,000** in all, $5,628,000, or (5,628,000).");
    expect(put(`On average 56${space}848.48.`)).toBe("On average 56,848.48.");
  });

  it("uses the marks of the person's own style, the one before decimals too", () => {
    const put = given(["5.628.000", "56.848,48", "1.234,5 %"], ",");
    expect(put("5_628_000, 56_848.48 and 1_234.5 %")).toBe("5.628.000, 56.848,48 and 1.234,5 %");
    // Parted as the person's own style does, or by thousands.
    expect(given(["56,28,000"])("56_28_000, 5_628_000")).toBe("56,28,000, 56,28,000");
  });
});

describe("negative", () => {
  it("leaves every number it wasn't given", () => {
    const put = given(["5,628,000"]);
    for (const text of ["Call 555_123_456.", "5_628_001", "5628000", "5,628,000", "2_000 people"]) expect(put(text)).toBe(thin(text));
  });

  it("leaves a figure parted by a comma, a point or an ordinary space, which could mean another number or two", () => {
    const put = given(["1.234", "1.200"], ",");
    for (const text of ["1,234", "1.234", "In group 1 200 rows are open"]) expect(put(text)).toBe(text);
  });

  it("leaves digits that are part of a longer number, a time, a date or a name", () => {
    const put = given(["5,628", "1,234", "30,100"]);
    for (const text of ["15_6281", "2025_628", "0.5_628", "x5_628", "5_62800", "Q1_234", "row1_234", "10:30_100", "2026-1_234", "1/1_234"]) expect(put(text)).toBe(thin(text));
  });

  it("leaves digits parted elsewhere than the figure is", () => {
    const put = given(["1,234", "2,025", "12,345,678"]);
    for (const text of ["Ages: 12_34", "20_25", "12_34_56_78"]) expect(put(text)).toBe(thin(text));
  });

  it("leaves one whose marks can't be told apart, or that runs into a list", () => {
    const put = given(["5,628", "56,850"]);
    for (const text of ["5_628,000", "5_628.100", "56_850,12_300", "56_850,1,2"]) expect(put(text)).toBe(thin(text));
  });

  it("leaves code and the names of links", () => {
    const put = given(["1,234"]);
    for (const text of ["`1_234`", "```\n1_234\n```", "```\n1_234", "[Budget 1_234](fw-page:p_1)"]) expect(put(text)).toBe(thin(text));
    expect(put("`x` 1_234 `1_234`")).toBe(thin("`x` 1,234 `1_234`"));
  });
});

describe("edge cases", () => {
  it("changes nothing before any figure is known, or for one with nothing between its digits", () => {
    expect(restyled(thin("5_628_000"), knownFigures())).toBe(thin("5_628_000"));
    expect(given(["99", "0.5", "", "—", "٥٬٦٢٨"])("9_900 and 5_628")).toBe(thin("9_900 and 5_628"));
  });

  it("puts back a figure below nothing, and one the model rounded to its whole part or fewer decimals", () => {
    expect(given(["-5,628", "56,848.48"])("-5_628, about 56_848 or 56_848.5")).toBe("-5,628, about 56,848 or 56,848.5");
  });

  it("takes a very long answer in its stride", () => {
    const put = given(["5,628"]);
    const from = performance.now();
    expect(put("1_23 `[".repeat(40_000)).length).toBe(280_000);
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

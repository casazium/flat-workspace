import { describe, expect, it } from "vitest";
import { knownFigures, learnFigures, restyled } from "./figures.ts";

/** Putting a figure chat was given back as the table writes it (decision 0169). */
const given = (written: string[], point = ".") => {
  const known = knownFigures(point);
  learnFigures(known, written);
  return (text: string) => restyled(text, known);
};

describe("positive", () => {
  it.each([[" "], ["\u00a0"], ["\u2009"], ["\u202f"]])("puts back a figure parted by the space %j, wherever it stands", (space) => {
    const put = given(["5,628,000", "56,848.48"]);
    const figure = ["5", "628", "000"].join(space);
    expect(put(`**${figure}** in all, $${figure}, or (${figure}).`)).toBe("**5,628,000** in all, $5,628,000, or (5,628,000).");
    expect(put(`On average 56${space}848.48.`)).toBe("On average 56,848.48.");
  });

  it("uses the marks of the person's own style, the one before decimals too", () => {
    const put = given(["5.628.000", "56.848,48", "1.234,5 %"], ",");
    expect(put("5 628 000, 56 848.48 and 1 234.5 %")).toBe("5.628.000, 56.848,48 and 1.234,5 %");
    expect(given(["56,28,000"])("56 28 000")).toBe("56,28,000");
  });
});

describe("negative", () => {
  it("leaves every number it wasn't given", () => {
    const put = given(["5,628,000"]);
    for (const text of ["Call 555 123 456.", "5 628 001", "5628000", "5,628,000", "2 000 people in 12 rooms"]) expect(put(text)).toBe(text);
  });

  it("leaves a figure parted by a comma or a point, which could mean another number", () => {
    const put = given(["1.234"], ",");
    for (const text of ["1,234", "1.234"]) expect(put(text)).toBe(text);
  });

  it("leaves digits that are part of a longer number or a name", () => {
    const put = given(["5,628", "1,234"]);
    for (const text of ["15 6281", "2025 628", "0.5 628", "x5 628", "5 62800", "Q1 234", "row_1 234"]) expect(put(text)).toBe(text);
  });
});

describe("edge cases", () => {
  it("changes nothing before any figure is known, or for one with nothing between its digits", () => {
    expect(restyled("5 628 000", knownFigures())).toBe("5 628 000");
    expect(given(["99", "0.5", "", "—", "٥٬٦٢٨"])("9 900 and 5 628")).toBe("9 900 and 5 628");
  });

  it("puts back a figure below nothing, and one the model rounded to its whole part or fewer decimals", () => {
    expect(given(["-5,628", "56,848.48"])("-5 628, about 56 848 or 56 848.5")).toBe("-5,628, about 56,848 or 56,848.5");
  });

  it("knows this browser's own mark when none is named", () => {
    const known = knownFigures();
    learnFigures(known, [new Intl.NumberFormat().format(1234567.5)]);
    expect(restyled("1 234 567.5", known)).toBe(new Intl.NumberFormat().format(1234567.5));
  });

  it("takes a very long answer in its stride", () => {
    const put = given(["5,628"]);
    const from = performance.now();
    expect(put("1 23 ".repeat(40_000)).length).toBe(200_000);
    expect(performance.now() - from).toBeLessThan(2_000);
  });
});

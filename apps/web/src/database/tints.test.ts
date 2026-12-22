import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { optionTint, TINTS } from "./tints.ts";

/** The colours of a select's options (decision 0124). */
const options = (...colors: (string | undefined)[]) => colors.map((color, i) => ({ id: `o_${i}`, ...(color === undefined ? {} : { color }) }));

const linear = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string) => {
  const [x, y] = [linear(a), linear(b)].sort((m, n) => n - m);
  return (x! + 0.05) / (y! + 0.05);
};

describe("positive", () => {
  it("gives the stored colour, by any of its names", () => {
    const o = options("gray", "blue", "yellow", "purple", "red", "green");
    expect(o.map((x) => optionTint(o, x.id))).toEqual(["grey", "blue", "amber", "violet", "rose", "green"]);
  });

  it("gives options without one a colour each, by their place", () => {
    const o = options(undefined, undefined, undefined);
    expect(o.map((x) => optionTint(o, x.id))).toEqual(["grey", "blue", "green"]);
  });

  it("has readable colours for each in the stylesheet, light and dark", () => {
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    for (const tint of TINTS) {
      const rule = new RegExp(`:is\\(\\.chip, \\.dot\\)\\[data-tint="${tint}"\\] \\{ background: light-dark\\((#\\w{6}), (#\\w{6})\\); color: light-dark\\((#\\w{6}), (#\\w{6})\\); \\}`).exec(css);
      expect(rule, tint).not.toBeNull();
      expect(contrast(rule![1]!, rule![3]!), `${tint} light`).toBeGreaterThanOrEqual(7);
      expect(contrast(rule![2]!, rule![4]!), `${tint} dark`).toBeGreaterThanOrEqual(7);
    }
  });
});

describe("negative", () => {
  it("gives none for an option that was removed", () => {
    expect(optionTint(options("blue"), "o_gone")).toBeUndefined();
    expect(optionTint([], null)).toBeUndefined();
  });

  it("doesn't take a colour it doesn't know, or a name every object has, for one", () => {
    const o = options("url(//x)", "constructor", "__proto__");
    expect(o.map((x) => optionTint(o, x.id))).toEqual(["grey", "blue", "green"]);
  });
});

describe("edge cases", () => {
  it("reads a colour whatever its case and spaces, and an empty one as none", () => {
    const o = options(" Purple ", "", "RED");
    expect(o.map((x) => optionTint(o, x.id))).toEqual(["violet", "blue", "rose"]);
  });

  it("starts again after the last colour", () => {
    const o = options(...Array.from({ length: TINTS.length + 1 }, () => undefined));
    expect(optionTint(o, `o_${TINTS.length}`)).toBe(TINTS[0]);
  });
});

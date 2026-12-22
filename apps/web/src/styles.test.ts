import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The stylesheet keeps to its foundation (decision 0126): shared colours that can be read, and a few sizes. */
const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The colours a `:root` block names. */
const named = (block: string) => Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\b/gi)].map((m) => [m[1]!, m[2]!]));
const roots = [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => m[1]!);
const light = named(roots[0]!);
const dark = { ...light, ...named(roots[1]!) };
/** Everything after the `:root` blocks. */
const rules = css.replace(/:root\s*\{[^}]*\}/g, "");

function luminance(hex: string): number {
  const part = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m) as [number, number];
  return (x + 0.05) / (y + 0.05);
}
/** Every name a `:root` block gives, colours and shadows. */
const names = new Set([...css.matchAll(/^\s*--([\w-]+):/gm)].map((m) => m[1]!));
const SIZES = ["12px", "14px", "16px", "18px", "24px", "26px", "32px", "0.92em", "inherit"];
const CORNERS = ["0", "3px", "6px", "8px", "12px", "50%", "999px", "inherit"];
/** A colour written out: hex, a colour function (but `color-mix` and `light-dark` of named ones), or a plain name. */
const RAW = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|(?<![\w-])(?:white|black|red|green|blue|yellow|orange|purple|pink|gr[ae]y|silver)(?![\w-])/gi;
/** What breaks the foundation in some rules, in words: every declaration's whole value is looked at. */
function strays(text: string): string[] {
  const out: string[] = [];
  for (const [, selector, body] of text.matchAll(/([^{};]*)\{([^{}]*)\}/g)) {
    for (const line of body!.split(";")) {
      const at = line.indexOf(":");
      if (at < 0) continue;
      const name = line.slice(0, at).trim().toLowerCase();
      const value = line.slice(at + 1).replace("!important", "").trim();
      // `font: 600 14px/1.5 serif`: the size is the part with a number and a unit, before any line height.
      const size = name === "font-size" ? value : name === "font" && value !== "inherit" ? (value.split(/\s+/).find((v) => /^[\d.]+[a-z%]+/i.test(v)) ?? value).split("/")[0]! : null;
      if (size !== null && !SIZES.includes(size)) out.push(`text ${size}`);
      if (/^border-.*radius$/.test(name)) for (const r of value.split(/\s+/)) if (!CORNERS.includes(r)) out.push(`corner ${r}`);
      if (!selector!.includes("[data-tint=")) for (const m of value.replace(/"[^"]*"/g, "").matchAll(RAW)) out.push(`colour ${m[0]}`);
      for (const m of value.matchAll(/var\(--([\w-]+)/g)) if (!names.has(m[1]!) && m[1] !== "since") out.push(`name --${m[1]}`);
    }
  }
  return out;
}

describe("positive", () => {
  it.each([["light", light], ["dark", dark]])("in %s, words can be read on every background, and controls' edges and the focus ring can be seen", (_, c) => {
    for (const back of ["paper", "surface", "hover"]) {
      for (const text of ["ink", "muted", "accent", "warn", "caution"]) expect(contrast(c[text]!, c[back]!), `${text} on ${back}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c["accent"]!, c[back]!), `focus on ${back}`).toBeGreaterThanOrEqual(3);
    }
    for (const back of ["paper", "surface"]) expect(contrast(c["control"]!, c[back]!), `control on ${back}`).toBeGreaterThanOrEqual(3);
    // The words on a filled button.
    for (const fill of ["accent", "warn"]) expect(contrast(c["paper"]!, c[fill]!), `paper on ${fill}`).toBeGreaterThanOrEqual(4.5);
  });

  it("each option colour can be read, in light and dark", () => {
    const tints = [...css.matchAll(/\[data-tint="(\w+)"\]\s*\{\s*background: light-dark\((#\w+), (#\w+)\); color: light-dark\((#\w+), (#\w+)\)/g)];
    expect(tints.map((t) => t[1]).sort()).toEqual(["amber", "blue", "green", "grey", "rose", "violet"]);
    for (const [, name, lightBack, darkBack, lightText, darkText] of tints) {
      expect(contrast(lightText!, lightBack!), `${name}, light`).toBeGreaterThanOrEqual(7);
      expect(contrast(darkText!, darkBack!), `${name}, dark`).toBeGreaterThanOrEqual(7);
    }
  });
});

describe("negative", () => {
  it("has no text size, corner or colour of its own, and no colour that isn't named", () => {
    expect(rules.length).toBeGreaterThan(10_000);
    expect(strays(rules)).toEqual([]);
  });

  it.each([
    ["font-size: 13px", "text 13px"],
    ["font: 600 11px/1.6 serif", "text 11px"],
    ["font-size: 85%", "text 85%"],
    ["font-size: small", "text small"],
    ["font-size: max(14px, 1vw)", "text max(14px, 1vw)"],
    ["border-radius: 4px", "corner 4px"],
    ["border-top-left-radius: 5px", "corner 5px"],
    ["color: #ddd", "colour #ddd"],
    ["color: red", "colour red"],
    ["border: 1px solid rgb(1 2 3)", "colour rgb("],
    ["background: hsl(1 2% 3%)", "colour hsl("],
    ["background: var(--wash)", "name --wash"],
  ])("would catch %s, also as a rule's last line without its semicolon", (declaration, found) => {
    expect(strays(`.a { ${declaration}; }`)).toEqual([found]);
    expect(strays(`@media print {\n  .a {\n    margin: 0;\n    ${declaration}\n  }\n}`)).toEqual([found]);
  });
});

describe("edge cases", () => {
  it("dark names every colour that changes, and nothing light doesn't", () => {
    const changed = Object.keys(named(roots[1]!));
    expect(roots).toHaveLength(2);
    expect(changed.filter((n) => !(n in light))).toEqual([]);
    // The same in both on purpose: the highlight behind commented words, and a moved block's bar.
    expect(Object.keys(light).filter((n) => !changed.includes(n)).sort()).toEqual(["mark", "moved"]);
  });

  it("contrast is measured as WCAG has it", () => {
    expect(contrast("#000000", "#ffffff")).toBe(21);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
    expect(contrast("#ffffff", "#ffffff")).toBe(1);
  });

  it("base rules carry no weight, so a screen's own rule wins wherever it stands", () => {
    const base = rules.slice(0, rules.indexOf("body {"));
    const weighty = [...base.matchAll(/(?:^|\})\s*([^{}]+)\{/g)].map((m) => m[1]!.trim()).filter((s) => !s.startsWith(":where(") && !s.startsWith("@media"));
    expect(weighty).toEqual(["button.primary", "button.risky", "button.danger:not(.link)", "a.button", "button.primary:hover:not(:disabled)", "button.danger:not(.link):hover:not(:disabled)", ".glyph"]);
  });
});

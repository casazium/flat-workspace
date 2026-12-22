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
/** What breaks the foundation in some rules, in words. */
function strays(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/font(?:-size)?:\s*(?:[\w-]+\s+)*?([\d.]+)(px|em|rem)/g)) if (!["12px", "14px", "16px", "18px", "24px", "26px", "32px", "0.92em"].includes(m[1]! + m[2]!)) out.push(`text ${m[1]}${m[2]}`);
  for (const m of text.matchAll(/border-radius:\s*([^;}]+)/g)) for (const r of m[1]!.trim().split(/\s+/)) if (!["0", "3px", "6px", "8px", "12px", "50%", "999px"].includes(r)) out.push(`corner ${r}`);
  for (const line of text.split("\n")) if (!line.includes("[data-tint=")) for (const m of line.matchAll(/#[0-9a-f]{3,8}\b(?=[^{]*(?:;|\}))/gi)) out.push(`colour ${m[0]}`);
  for (const m of text.matchAll(/var\(--([\w-]+)/g)) if (!(m[1]! in light) && m[1] !== "since") out.push(`name --${m[1]}`);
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

  it("would catch one", () => {
    expect(strays(".a { font-size: 13px; border-radius: 4px; color: #ddd; }\n.b { font: 11px/1.6 serif; background: var(--wash); }")).toEqual(["text 13px", "text 11px", "corner 4px", "colour #ddd", "name --wash"]);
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
    expect(weighty).toEqual(["button.primary", "button.risky", "button.danger:not(.link)", "button.primary:hover:not(:disabled)", "button.danger:not(.link):hover:not(:disabled)", ".glyph"]);
  });
});

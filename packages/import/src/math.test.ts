import { growth } from "@workspace/export/workspace/testing";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { importWith } from "./importer.ts";
import { inlineHost } from "./inline-host.ts";
import { readMarkdown } from "./readers/markdown.ts";
import { coverMath } from "./readers/math.ts";
import type { SignNode } from "./readers/signs.ts";
import type { Block, Inline, ProseMirrorJson } from "./types.ts";

// Math kept as it was written (decision 0167): nothing in a formula is read as formatting.

const read = async (text: string) => {
  const bundle = await importWith(inlineHost, [{ path: "p.md", bytes: new TextEncoder().encode(text) }, { path: "Plan.md", bytes: new TextEncoder().encode("x") }]);
  const shown = (n: ProseMirrorJson): string => {
    if (n.type === "text") return n.marks?.length ? `<${n.marks.map((m) => m.type).join("+")}:${n.text}>` : n.text!;
    if (n.type === "mention") return "@Plan";
    if (n.type === "hardBreak") return "⏎";
    return (n.content ?? []).map(shown).join(n.type === "paragraph" || n.type === "heading" ? "" : "|");
  };
  const page = bundle.pages.find((p) => p.path === "p.md")!;
  const math = bundle.report.items.filter((i) => i.file === "p.md" && i.code === "math-kept");
  return { text: shown(page.doc), title: page.title, math: math.reduce((n, i) => n + i.count, 0), lines: math.flatMap((i) => i.sampleLines), codes: bundle.report.items.filter((i) => i.file === "p.md" && i.outcome !== "exact").map((i) => i.code) };
};

describe("positive", () => {
  it.each([
    ["$a*b*c$", 1],
    ["$x_1 + _y_ + z_2$ and $a*b$ by $c*d$", 3],
    ["$\\{a\\} \\\\ \\_ \\alpha$", 1],
    ["$a<b>c$ and $f[x](y)$", 2],
    ["$\\text{if } x*y*z$", 1],
    ["$2x*3y*z$", 1],
    ["$$a*b*c$$ in a line", 1],
    ["a $$a*b $x c*d$$ with a dollar in it", 1],
  ])("keeps every character of %s, and says it isn't drawn", async (source, count) => {
    const got = await read(source);
    expect(got.text).toBe(source);
    expect(got.math).toBe(count);
  });

  it("keeps a block of math whole, whose lines would start a list, a heading or a quote", async () => {
    const block = "$$\na_1*b*c\n- y\n# z\n= w\n\\\\\n$$";
    const got = await read(`Before *it*.\n\n${block}\n\nAfter.`);
    expect(got.text).toBe(`Before <italic:it>.|${block}|After.`);
    expect(got).toMatchObject({ math: 1, lines: [3], codes: ["math-kept"] });
  });

  it("keeps it in headings, lists, quotes, callouts, tables, footnotes and link words", async () => {
    expect(await read("# H $p*q*r$")).toMatchObject({ text: "H $p*q*r$", title: "H $p*q*r$", math: 1 });
    expect((await read("- a $p*q*r$\n- [ ] $s*t*u$")).text).toContain("$s*t*u$");
    expect((await read("> [!note] T $a*b*c$\n> then $d*e*f$ and\n> $$\n> g*h*i\n> $$")).text).toBe("<bold:T $a*b*c$>|then $d*e*f$ and\n$$\ng*h*i\n$$");
    expect((await read("| a |\n|---|\n| $x_1*y_1*z$ |")).text).toContain("$x_1*y_1*z$");
    expect((await read("x[^n]\n\n[^n]: $j*j*j$")).text).toContain("$j*j*j$");
    expect((await read("[$l*m*n$](https://e.com)")).text).toBe("<link:$l*m*n$>");
  });

  it("still reads the formatting, links and highlights around it", async () => {
    expect((await read("**bold $a*b*c$** [[Plan]] ==hi $x*y*z$== *so*")).text).toBe("<bold:bold $a*b*c$> @Plan <bold:hi $x*y*z$> <italic:so>");
  });
});

describe("negative", () => {
  it.each([
    ["$5 *a* $10", "$5 <italic:a> $10"],
    ["US$5 *x* to US$6 *y*", "US$5 <italic:x> to US$6 <italic:y>"],
    ["$5 *or so* 6$", "$5 <italic:or so> 6$"],
    ["$HOME/a *b* $PATH/c *d*", "$HOME/a <italic:b> $PATH/c <italic:d>"],
    ["**$** and **€** or **$**", "<bold:$> and <bold:€> or <bold:$>"],
    ["_$_ or _$_", "<italic:$> or <italic:$>"],
    ["pay $some *big* money now$", "pay $some <italic:big> money now$"],
    ["\\$a *b* c\\$", "$a <italic:b> c$"],
    ["$a *b*\n*c* d$", "$a <italic:b>\n<italic:c> d$"],
    ["The $$ *place* and the $$ one", "The $$ <italic:place> and the $$ one"],
    ["$alone *x* y", "$alone <italic:x> y"],
    ["$x *a* $ y", "$x <italic:a> $ y"],
    ["$a*b*c$d and $a*b*$5", "$a<italic:b>c$d and $a<italic:b>$5"],
    ['<span title="$a">b *c* d$</span>', '<span title="$a">b <italic:c> d$</span>'],
    ["[x](https://e.com/$a$) *b* c$", "<link:x> <italic:b> c$"],
    ["$$$a*b*c$$$", "$$$a<italic:b>c$$$"],
  ])("leaves money, names and stray signs alone: %s", async (source, text) => {
    expect(await read(source)).toMatchObject({ text, math: 0 });
  });

  it("finds none in code, addresses, or across a code span", async () => {
    expect((await read("`$a*b*c$` and $a `b` c$")).math).toBe(0);
    expect((await read("```\n$a*b$\n```\n\n    $c*d$")).math).toBe(0);
    expect((await read("https://e.com/$a$b$ and [x](https://e.com/$a$)")).math).toBe(0);
  });

  it("doesn't join signs in two paragraphs or two cells", async () => {
    expect((await read("$a *b*\n\n*c* d$")).text).toBe("$a <italic:b>|<italic:c> d$");
    expect((await read("$$\na *b*\n\n*c*\n$$")).text).toContain("<italic:b>");
    expect((await read("| $a | b$ |\n|---|---|\n| *c* | d |")).math).toBe(0);
  });
});

describe("edge cases", () => {
  it("keeps the longest formula in a line, and reads one a character longer as before", async () => {
    const formula = (n: number) => `$${"a*".repeat(n / 2)}$`;
    expect(await read(`x ${formula(1_000)}`)).toMatchObject({ text: `x ${formula(1_000)}`, math: 1 });
    expect((await read(`x ${formula(1_002)}`)).math).toBe(0);
  });

  it("keeps Windows line ends, emoji and other scripts in place", async () => {
    expect((await read("é 🚀 $α*β*γ$ 价格\r\n\r\n$$\r\na*b*c\r\n$$\r\n")).text).toBe("é 🚀 $α*β*γ$ 价格|$$\r\na*b*c\r\n$$");
  });

  it("puts math back in a text that lost its place to a bare address", async () => {
    expect((await read("mail a@b.co $u*v*w$ or c@d.co $x*y*z$ end")).text).toBe("mail <link:a@b.co> $u*v*w$ or <link:c@d.co> $x*y*z$ end");
  });

  it("never lets a covering character through, even from a page past the depth limit or full of them", async () => {
    const covers = "\ue000\ue5a5\uf123\uf8d0";
    const deep = JSON.stringify(readMarkdown(`${"> ".repeat(150)}$a*b*c$`, "p.md").blocks);
    expect(deep).toContain("$a*b*c$");
    expect(deep).not.toMatch(/[\ue000\ue5a5\uf123\uf8d0]/);
    expect((await read(`\ue000 $a*b*c$`)).text).toBe("\ue000 $a*b*c$");
    // With none left to use, the page is read as it was before.
    expect(await read(`${covers} $a*b*c$`)).toMatchObject({ text: `${covers} $a<italic:b>c$`, math: 0 });
  });

  it("keeps the source's length and every place when it covers", () => {
    const root = { type: "root", children: [] };
    expect(coverMath("no signs", root)).toBeNull();
    expect(coverMath("$5", root)).toBeNull();
    const block = "a\n$$\nx*y\n$$\nb";
    const covered = coverMath(block, root)!;
    expect(covered.text).toBe("a\n$$\n\ue000\ue000\ue000\n$$\nb");
    const node: SignNode = { type: "text", value: "\ue000\ue000\ue000" };
    expect(covered.restore(node)).toBe("\ue000\ue000\ue000");
    expect(covered.restore({ ...node, run: 0 })).toBe("x*y");
    expect(covered.restore({ type: "text" })).toBe("");
  });

  it("loses no word of any page, and reads one with no math as it did without this", () => {
    const words = (source: string, plain: boolean): string => {
      const inline = (i: Inline): string => (i.k === "text" ? i.text : i.k === "break" ? "\n" : i.k === "bracket" ? i.ordinary.map(inline).join("") : "");
      const block = (b: Block): string => (b.k === "code" ? b.text : JSON.stringify(b, (_k, v: unknown) => (v && typeof v === "object" && (v as Inline).k === "text" ? inline(v as Inline) : v)));
      return readMarkdown(source, "p.md", plain).blocks.map(block).join("\n");
    };
    const piece = fc.constantFrom("$", "$$", "*", "_", "\\", "a", "b c", " ", "\n", "\n\n", "> ", "- ", "| ", "`", "[", "](u)", "<b>", "5", "&amp;", "a@b.co");
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 30 }), (parts) => {
        const source = parts.join("");
        const got = words(source, false);
        expect(got).not.toMatch(/[\ue000\ue5a5\uf123\uf8d0]/);
        if (!readMarkdown(source, "p.md").report.some((i) => i.code === "math-kept")) expect(got).toBe(words(source, true));
      }),
      { numRuns: 3_000 },
    );
  });

  it("finds math in linear time in pages made of its signs", { timeout: 60_000 }, () => {
    for (const [piece, times] of [["$a ", 60_000], ["$$ a\n", 60_000], ["$a$ ", 60_000], ["$$\na\n$$\n", 30_000], ["$$\n\n", 60_000], ["$a{", 60_000]] as const) {
      const finding = (n: number) => {
        const source = piece.repeat(n);
        const position = { start: { line: 1, offset: 0 }, end: { offset: source.length } };
        coverMath(source, { type: "root", children: [{ type: "paragraph", position, children: [] }] });
      };
      expect(growth(finding, times / 4), piece).toBeLessThan(8);
    }
  });
});

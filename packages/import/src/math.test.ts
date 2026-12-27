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
    ["$x_1*y_1 + z_2$ and $a*b$ by $c*d$", 3],
    ["$\\{a\\} \\\\ \\_ \\alpha$", 1],
    ["$a<b*c*d$ and $A[i][j]*b*c$", 2],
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
    ["[$x](https://e.com) *a* b$", "<link:$x> <italic:a> b$"],
    ["[$x](u) *a* b$", "$x (u) <italic:a> b$"],
    ["$x [[Plan]] y$ *a*", "$x @Plan y$ <italic:a>"],
    ["Cost ($) *a* ($)", "Cost ($) <italic:a> ($)"],
    ["$5<b>$6</b> *x*", "$5<bold:$6> <italic:x>"],
    ["$*a* j@k.co$ or $x *a* www.e.com$", "$<italic:a> <link:j@k.co>$ or $x <italic:a> <link:www.e.com$>"],
    ["$x *a* $ y", "$x <italic:a> $ y"],
    ["$a*b*c$d and $a*b*$5", "$a<italic:b>c$d and $a<italic:b>$5"],
    ['<span title="$a">b *c* d$</span>', '<span title="$a">b <italic:c> d$</span>'],
    ["[x](https://e.com/$a$) *b* c$", "<link:x> <italic:b> c$"],
    ["Budget ($) vs [[Plan]] ($)", "Budget ($) vs @Plan ($)"],
    ["**Cost ($)** and *profit* ($)", "<bold:Cost ($)> and <italic:profit> ($)"],
    ["Cost ($)[^1], price ($)[^2]\n\n[^1]: a\n\n[^2]: b", "Cost ($)[1], price ($)[2]|Notes|a|b"],
    ["**$100** – **200$**", "<bold:$100> – <bold:200$>"],
    ["Area: $$ *a*\nSee **bold** and [[Plan]].\nAlso: $$", "Area: $$ <italic:a>\nSee <bold:bold> and @Plan.\nAlso: $$"],
    ["For [a, b]($a < b$) *c*", "For [a, b]($a < b$) <italic:c>"],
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
  // `$$` as a price, and formatting between two prices.
  it.each([
    "- Nopa $$\n- Zuni $$",
    "1. *Nopa* $$\n2. Zuni $$",
    "- [ ] Sushi $$\n- [x] Thai $$",
    "Place | Price $$\n--- | ---\nThai | 5 $$",
    "Name | Tier\n---|---\nSushi | $$\n*Thai* | $$\nPizza | $$",
    "$$ | *a*\n---|---\n$$ | *b*\n$$ | c $$",
    "## Sushi $$\n*Good.* 4/5\n## Thai $$",
    "## Nopa $$\n[q]: menu.md\n## Zuni $$\n\n[Menu][q]",
    "## Nopa $$\n| a | b |\n|---|---|\n| 1 | 2 |\n## Zuni $$",
    "> Nopa $$\n> - *a* $$",
    "$$ Nopa\n- *a*\n- b $$",
    "- $$\n- *a* $$",
    "- $$ Nopa\n- *a*\n  b $$",
    "> $$\n> *a*\n> > b $$",
    "$$ Nopa\n- a*b*c\n- d $$",
    "- $$\n- a*b*c\n  d $$",
    "> $$\n> a*b*c\n> > d $$",
    "$中文 a*b*c 文字$ 好",
    "$$\n# t\n[q]: menu.md\n$$\n\n[Menu][q]",
    "Area: $$\nx\n$$\nso d*e*f g",
    "Nopa $$\r\n- *a*\r\n- Zuni $$",
    "*$50* - *40$*",
    "$1, *2*, 3$",
    "($5 *a*)$",
    "$A/*x*/$ b",
    "$中文 *强调* 文字$ 好",
  ])("reads %j as it did without this", (source) => {
    const [got, before] = [readMarkdown(source, "p.md"), readMarkdown(source, "p.md", true)];
    expect(got.blocks).toEqual(before.blocks);
  });

  it("changes no list, table or heading for a `$$` after words, whatever is round it", () => {
    const line = fc.tuple(fc.constantFrom("", "- ", "1. ", "  - ", "> ", "> - ", "## ", "| ", "- [ ] "), fc.constantFrom("*a* ", "Nopa ", "x | ", "5 "), fc.constantFrom("", "$$", "$$", "$$ |", "*b*")).map((parts) => parts.join(""));
    fc.assert(
      fc.property(fc.array(fc.oneof({ weight: 6, arbitrary: line }, fc.constantFrom("", "---|---", "[q]: menu.md", "---", "[q]")), { maxLength: 12 }), fc.constantFrom("\n", "\r\n"), (lines, end) => {
        const source = lines.join(end);
        expect(readMarkdown(source, "p.md").blocks).toEqual(readMarkdown(source, "p.md", true).blocks);
      }),
      { numRuns: 1_500 },
    );
  });

  it("keeps a highlight, a link and a hidden note where they were, beside a formula and an address", async () => {
    expect((await read("$x ==hi== y$")).text).toBe("$x <bold:hi> y$");
    const [hidden, linked] = [await read("%%secret%% $a*b*c$, ask ann\\@b.co"), await read("See [[Plan]]: $a*b*c$, ask /ann@b.co")];
    expect(hidden.text).not.toContain("secret");
    expect(linked.text).toContain("See @Plan: ");
    expect((await read("Hi $a*b*c$, ask /ann@b.co")).text).toContain("Hi $a*b*c$, ask /");
  });

  it("covers a block that holds what looks like a list or a heading, and reads what comes after", async () => {
    expect((await read("$$\na*b*c\n- y\n# z\n$$\n- after *x*")).text).toBe("$$\na*b*c\n- y\n# z\n$$|after <italic:x>");
    expect((await read("> - $$\n>   x*y*z\n>   $$")).text).toBe("$$\nx*y*z\n$$");
  });

  it("reads a tag that starts between two signs", async () => {
    expect(await read("$x <b>y$ *z*</b>")).toMatchObject({ text: expect.stringMatching(/^\$x <bold:y\$ ?>/), math: 0 });
  });

  it("shows no hidden note between two signs", async () => {
    expect((await read("Price ($) %%secret%% ($)")).text).toBe("Price ($)  ($)");
    expect((await read("$a %%secret%% b$")).text).toBe("$a  b$");
  });

  it("takes `$$` signs in order, so what's between two blocks is read", async () => {
    expect(await read("Area: $$\nx*y*z\n$$\nSee **bold** and [[Plan]].\nAlso: $$\nu*v*w\n$$")).toMatchObject({ text: "Area: $$\nx<italic:y>z\n$$\nSee <bold:bold> and @Plan.\nAlso: $$\nu<italic:v>w\n$$" });
    expect((await read("- $$\n  x*y*z\n  $$\n- see **b**\n- $$\n  u*v*w\n  $$")).text).toBe("$$\nx*y*z\n$$|see <bold:b>|$$\nu*v*w\n$$");
    expect((await read("Area: $$\nx\n$$\nso d*e*f g\n$$\nu*v*w\n$$")).text).toBe("Area: $$\nx\n$$\nso d<italic:e>f g\n$$\nu*v*w\n$$");
    // One with no partner doesn't turn those after it round.
    expect((await read("$$\nSee the *two* plans.\n$$\nu*v*w\n$$")).text).toBe("$$\nSee the <italic:two> plans.\n$$\nu*v*w\n$$");
  });

  it("leaves a formula alone whose cover would change what's round it, and keeps the others", async () => {
    expect((await read("![i $[0,1)$](f.png) $p*q*r$ a\\@b.co $u*v*w$ c")).text).toContain("$p*q*r$ a@b.co $u*v*w$ c".replace("a@b.co", "<link:a@b.co>"));
    expect((await read("&#xE000; then $a*b$ and $c*d$")).text).toBe("\ue000 then $a<italic:b$ and $c>d$");
    for (const source of ['[x](u "t $a"b$") $p*q*r$', '![$x$][r] $p*q*r$\n\n[r]: u "a $b$"']) expect(JSON.stringify(readMarkdown(source, "p.md"))).not.toMatch(/[\ue000\ue5a5\uf123\uf8d0]/);
  });

  it("keeps a line of math that starts with a quote's sign, in a quote and out of one", async () => {
    expect((await read("$$\na*b*c\n> d\n$$")).text).toBe("$$\na*b*c\n> d\n$$");
    expect((await read("> $$\n> a*b*c\n> > d\n> $$")).text).toBe("$$\na*b*c\n> d\n$$");
  });

  it("keeps it in the words of a named link, and a table's `\\|` is still a `|`", async () => {
    expect((await read("[$l*m*n$][r]\n\n[r]: https://e.com")).text).toBe("<link:$l*m*n$>");
    expect((await read("| a |\n|---|\n| $x\\|y*z*w$ |")).text).toContain("$x|y*z*w$");
  });

  it("keeps it in a page whose opening lines only look like fields", async () => {
    expect((await read("---\njust $a*b*c$ words\n---\n\n$d*e*f$")).text).toContain("$d*e*f$");
  });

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

  it("keeps the source's length and every place when it covers, and covers nothing it can't put back", () => {
    const page = (text: string, value: string): SignNode => ({ type: "root", children: [{ type: "paragraph", position: { start: { line: 1, offset: 0 }, end: { offset: text.length } }, children: [{ type: "text", value }] }] });
    const cover = (text: string, parse = (t: string) => page(t, t)) => coverMath(text, page(text, text), parse);
    expect([cover("no signs"), cover("$5"), cover("$a$\rb")]).toEqual([null, null, null]);
    const covered = cover("a\n$$\nx*y\n$$\nb and $z$")!;
    expect(covered.text).toBe("a\n$$\n\ue000\ue000\ue000\n$$\nb and $\ue000$");
    expect(covered.places).toEqual([{ start: 2, end: 11 }, { start: 18, end: 21 }]);
    expect(covered.restore(covered.root.children![0]!.children![0]!)).toBe("a\n$$\nx*y\n$$\nb and $z$");
    // A parse that loses the cover, moves it, or adds to it.
    expect(cover("$a$", (t) => page(t, "$$"))).toBeNull();
    expect(cover("$ab$", (t) => page(t, "$\ue000$"))).toBeNull();
    expect(cover("$ab$", (t) => page(t, `${t} \ue000`))).toBeNull();
  });

  it("loses no word or link of any page, and reads one with no math as it did without this", () => {
    const read = (source: string, plain: boolean) => {
      const page = readMarkdown(source, "p.md", plain);
      let words = "";
      let links = 0;
      const walk = (v: unknown): void => {
        if (Array.isArray(v)) return v.forEach(walk);
        if (typeof v !== "object" || v === null) return;
        const i = v as Inline;
        if (i.k === "text") words += i.text;
        if ("link" in i && i.link) links++;
        // A picture's words are in its description.
        if (i.k === "image") words += i.alt;
        Object.values(v).forEach(walk);
      };
      walk(page.blocks);
      return { all: JSON.stringify([page.title, page.blocks]), letters: words.replace(/[^A-Za-z]/g, ""), links, math: page.report.some((i) => i.code === "math-kept") };
    };
    const piece = fc.constantFrom("$", "$", "$$", "*", "**", "_", "\\", "a", "b c", "word", "de fg", "[^n]", "\n\n[^n]: x\n\n", " ", "\n", "\n\n", "> ", "- ", "| ", "`", "[", "]", "](u)", "![", '](u "t', '")', "(", ")", "<b>", "</b>", "5", "h\\@i.co", "j@k.co", "\n| a |\n|---|\n");
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 30 }), (parts) => {
        const source = parts.join("");
        // Links in double brackets are read by signs.ts, which the plain reading is without.
        fc.pre(!source.includes("[["));
        const [got, before] = [read(source, false), read(source, true)];
        expect(got.all).not.toMatch(/[\ue000\ue5a5\uf123\uf8d0]/);
        expect(got.letters).toBe(before.letters);
        expect(got.links).toBe(before.links);
        if (!got.math) expect(got.all).toBe(before.all);
      }),
      { numRuns: 4_000 },
    );
  });

  it("finds math in linear time in pages made of its signs", { timeout: 60_000 }, () => {
    for (const [piece, times] of [["$a ", 60_000], ["$$ a\n", 60_000], ["$a$ ", 60_000], ["$$\na\n$$\n", 30_000], ["$$\n\n", 60_000], ["$a{", 60_000]] as const) {
      const finding = (n: number) => {
        const source = piece.repeat(n);
        const position = { start: { line: 1, offset: 0 }, end: { offset: source.length } };
        // The parser's own time isn't counted.
        const parsed = (text: string) => ({ type: "root", children: [{ type: "paragraph", position, children: [{ type: "text", value: text, position }] }] });
        coverMath(source, parsed(source), parsed);
      };
      expect(growth(finding, times / 4), piece).toBeLessThan(8);
    }
  });
});

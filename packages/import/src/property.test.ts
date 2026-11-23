import { parseDoc } from "@workspace/editor";
import { rng } from "@workspace/editor/fixtures";
import { Property } from "@workspace/schema";
import { describe, expect, it } from "vitest";
import { buildPage } from "./testing.ts";
import { scanCsv } from "./readers/csv.ts";
import { readCsv } from "./readers/csv.ts";
import { readHtml } from "./readers/html.ts";
import { readMarkdown } from "./readers/markdown.ts";
import { isClean } from "./text.ts";
import type { ProseMirrorJson } from "./types.ts";

/**
 * Invariants over generated input. Expected text comes from the generator's own model, never from a second
 * extraction with the same parser, so a reader that loses text can't agree with itself.
 */
type Rand = { int: (n: number) => number; pick: <T>(x: readonly T[]) => T };
const rand = (seed: number): Rand => {
  const r = rng(seed);
  const int = (n: number) => Math.floor(r() * n);
  return { int, pick: (x) => x[int(x.length)]! };
};

const WORDS = ["alpha", "beta", "gamma", "delta", "日本語", "émoji", "😀", "zeta", "x1", "tail"];

const textOfDoc = (doc: ProseMirrorJson): string => {
  const out: string[] = [];
  const walk = (n: ProseMirrorJson) => {
    if (n.text) out.push(n.text);
    (n.content ?? []).forEach(walk);
    out.push(" ");
  };
  walk(doc);
  return out.join("");
};

const assertClean = (doc: ProseMirrorJson) => {
  const stack = [doc];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.text !== undefined) expect(isClean(n.text)).toBe(true);
    for (const m of n.marks ?? []) if (m.type === "link") expect(String(m.attrs?.["href"])).toMatch(/^(https?:\/\/|mailto:)/i);
    stack.push(...(n.content ?? []));
  }
};

/** A random Markdown document and the words its model says must survive. */
function markdownModel(r: Rand): { source: string; words: string[] } {
  const words: string[] = [];
  const w = () => {
    const word = `${r.pick(WORDS)}${words.length}`;
    words.push(word);
    return word;
  };
  const inline = () => {
    const a = w();
    switch (r.int(6)) {
      case 0: return `**${a}**`;
      case 1: return `*${a}*`;
      case 2: return `~~${a}~~`;
      case 3: return `\`${a}\``;
      case 4: return `[${a}](https://example.com/${words.length})`;
      default: return a;
    }
  };
  const para = () => Array.from({ length: 1 + r.int(4) }, inline).join(" ");
  const blocks: string[] = [];
  const count = 1 + r.int(10);
  for (let i = 0; i < count; i++) {
    switch (r.int(8)) {
      case 0: blocks.push(`${"#".repeat(1 + r.int(6))} ${para()}`); break;
      case 1: blocks.push(`> ${para()}`); break;
      case 2: blocks.push(`- ${para()}\n- [x] ${para()}\n  - ${para()}`); break;
      case 3: blocks.push(`1. ${para()}\n2. ${para()}`); break;
      case 4: blocks.push("```js\n" + w() + "\n```"); break;
      case 5: blocks.push(`| ${w()} | ${w()} |\n|---|---|\n| ${para()} | ${w()} |`); break;
      case 6: blocks.push("---"); break;
      default: blocks.push(para());
    }
  }
  return { source: `${blocks.join("\n\n")}\n`, words };
}

function htmlModel(r: Rand): { source: string; words: string[] } {
  const words: string[] = [];
  const w = () => {
    const word = `${r.pick(WORDS)}${words.length}`;
    words.push(word);
    return word;
  };
  const inline = () => {
    const a = w();
    const tag = r.pick(["b", "i", "u", "s", "code", "span", "mark"]);
    return r.int(3) === 0 ? `<a href="https://example.com/${words.length}">${a}</a>` : `<${tag}>${a}</${tag}>`;
  };
  const block = (depth: number): string => {
    const kind = depth > 3 ? 0 : r.int(9);
    switch (kind) {
      case 1: return `<h${1 + r.int(6)}>${inline()}</h${1 + r.int(1)}>`;
      case 2: return `<ul><li>${inline()}${block(depth + 1)}</li><li>${w()}</li></ul>`;
      case 3: return `<blockquote>${block(depth + 1)}</blockquote>`;
      case 4: return `<table><tr><th>${w()}</th><td colspan="2">${block(depth + 1)}</td></tr><tr><td>${w()}</td></tr></table>`;
      case 5: return `<details><summary>${w()}</summary>${block(depth + 1)}</details>`;
      case 6: return `<div>${inline()}<p>${inline()}</p>${w()}</div>`;
      case 7: return `<pre>${w()}</pre>`;
      case 8: return `<h2>${w()}<ul><li>${w()}</li></ul></h2>`;
      default: return `<p>${inline()} ${inline()}</p>`;
    }
  };
  const source = Array.from({ length: 1 + r.int(8) }, () => block(0)).join("");
  return { source, words };
}

const missing = (text: string, words: readonly string[]) => words.filter((word) => !text.includes(word));

describe("reader invariants", () => {
  describe("positive", () => {
    it("Markdown: every generated word survives into a valid document", () => {
      for (let seed = 1; seed <= 400; seed++) {
        const { source, words } = markdownModel(rand(seed));
        const doc = buildPage(readMarkdown(source, "p.md"));
        expect(() => parseDoc(doc)).not.toThrow();
        expect(missing(textOfDoc(doc), words), `seed ${seed}\n${source}\n${JSON.stringify(doc).slice(0, 500)}`).toEqual([]);
        assertClean(doc);
      }
    }, 60_000);

    it("HTML: every generated word survives into a valid document", () => {
      for (let seed = 1; seed <= 400; seed++) {
        const { source, words } = htmlModel(rand(seed));
        const doc = buildPage(readHtml(source, "p.html"));
        expect(() => parseDoc(doc)).not.toThrow();
        expect(missing(textOfDoc(doc), words), `seed ${seed}\n${source}`).toEqual([]);
        assertClean(doc);
      }
    }, 60_000);

    it("CSV: a generated table scans back to exactly its cells", () => {
      const nasty = ["plain", "with,comma", 'with"quote', "line\nbreak", "cr\r\nlf", "", " spaced ", "日本語", ";semi", "tab\there"];
      for (let seed = 1; seed <= 300; seed++) {
        const r = rand(seed);
        const delimiter = r.pick([",", ";", "\t", "|"]);
        const columns = 1 + r.int(5);
        const table = Array.from({ length: 1 + r.int(8) }, () => Array.from({ length: columns }, () => `${r.pick(nasty)}`));
        // A lone empty field on a line is a blank line, so keep rows distinguishable.
        for (const row of table) row[0] = `r${row[0]}`;
        const quote = (c: string) => `"${c.replaceAll('"', '""')}"`;
        const eol = r.pick(["\n", "\r\n", "\r"]);
        const text = table.map((row) => row.map(quote).join(delimiter)).join(eol) + (r.int(2) ? eol : "");
        expect(scanCsv(text, delimiter).rows, `seed ${seed}`).toEqual(table);
      }
    });
  });

  describe("negative", () => {
    const noise = (r: Rand, alphabet: string, max: number) => Array.from({ length: r.int(max) }, () => alphabet[r.int(alphabet.length)]).join("");

    it("Markdown: random syntax never produces an invalid document", () => {
      for (let seed = 1; seed <= 500; seed++) {
        const source = noise(rand(seed), "# *_`~[]()!<>-+|:\\\n\n abc123.^=\"'&;/", 300);
        const doc = buildPage(readMarkdown(source, "p.md"));
        expect(() => parseDoc(doc), `seed ${seed}: ${JSON.stringify(source)}`).not.toThrow();
        assertClean(doc);
      }
    }, 60_000);

    it("HTML: random tag soup never produces an invalid document", () => {
      const tags = ["p", "b", "i", "a", "ul", "ol", "li", "table", "tr", "td", "th", "h1", "h4", "pre", "code", "div", "details", "summary", "blockquote", "br", "hr", "img", "input", "select", "option", "caption", "thead", "aside", "form", "svg", "script"];
      for (let seed = 1; seed <= 500; seed++) {
        const r = rand(seed);
        const source = Array.from({ length: r.int(40) }, () => {
          const tag = r.pick(tags);
          const attrs = r.pick(["", ' href="javascript:x"', ' href="https://e.com"', ' colspan="3"', ' rowspan="2"', ' src="a.png"', ' type="checkbox"', ' start="0"']);
          return r.pick([`<${tag}${attrs}>`, `</${tag}>`, "text ", "&amp;", `<${tag}>x</${tag}>`]);
        }).join("");
        const doc = buildPage(readHtml(source, "p.html"));
        expect(() => parseDoc(doc), `seed ${seed}: ${source}`).not.toThrow();
        assertClean(doc);
      }
    }, 60_000);

    it("CSV: random bytes produce valid properties and keep every raw cell", () => {
      for (let seed = 1; seed <= 500; seed++) {
        const r = rand(seed);
        const source = noise(r, 'ab1,;|\t"\r\n.-=%$', 200);
        const db = readCsv(source, "d.csv");
        for (const column of db.columns) expect(() => Property.parse(column.property)).not.toThrow();
        for (const row of db.rows) {
          expect(row.raw).toHaveLength(db.columns.length);
          expect(row.values).toHaveLength(db.columns.length);
        }
      }
    });
  });

  describe("edge cases", () => {
    it("is deterministic: the same source gives the same document", () => {
      for (let seed = 1; seed <= 50; seed++) {
        const { source } = markdownModel(rand(seed));
        expect(buildPage(readMarkdown(source, "p.md"))).toEqual(buildPage(readMarkdown(source, "p.md")));
      }
    });

    it("handles empty and whitespace-only input in every reader", () => {
      for (const source of ["", " ", "\n\n", "\t"]) {
        expect(() => parseDoc(buildPage(readMarkdown(source, "p.md")))).not.toThrow();
        expect(() => parseDoc(buildPage(readHtml(source, "p.html")))).not.toThrow();
        expect(() => readCsv(source, "d.csv")).not.toThrow();
      }
    });
  });
});

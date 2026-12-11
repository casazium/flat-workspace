import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/** Inputs for the parity test: the golden workspaces, and cases written for the places engines differ. */
export type Case = { id: string; files: { path: string; bytes: Uint8Array }[]; /** Imports cleanly: nothing to fall back on. */ clean?: true };

const FIXTURES = new URL("../../../fixtures/open-formats/", import.meta.url).pathname;

function walk(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? walk(full) : [full];
    });
}
const folder = (id: string, dir: string): Case => ({
  id,
  files: walk(dir)
    .filter((f) => relative(dir, f) !== "expected.json")
    .map((f) => ({ path: relative(dir, f).replaceAll("\\", "/"), bytes: new Uint8Array(readFileSync(f)) })),
});

/** Every golden workspace the fidelity suite scores, and the demo workspace. */
export function goldenWorkspaces(root = FIXTURES): Case[] {
  const cases: Case[] = [];
  for (const format of ["markdown", "html", "csv"]) {
    for (const name of readdirSync(join(root, format)).sort()) {
      const dir = join(root, format, name);
      if (statSync(dir).isDirectory()) cases.push(folder(`${format}/${name}`, dir));
    }
  }
  cases.push(folder("demo-workspace", join(root, "demo-workspace")));
  return cases;
}

const text = (path: string, body: string) => ({ path, bytes: new TextEncoder().encode(body) });

/**
 * Where engines could differ (docs/design/import-check.md, section 2): Unicode normalization and ignorable characters
 * in names, named entities (decoded by a table, not the DOM), and nesting deep enough to meet a small worker stack.
 * Written here rather than as files, so no file system can renormalize the names.
 */
export const ENGINE_CASES: Case[] = [
  {
    id: "names: NFC and NFD, alike and apart",
    files: [text("Café.md", "# NFC\n"), text("Café.md", "# NFD\n"), text("résumé/notes.md", "inside\n"), text("Ünïcödé/ページ.md", "日本語\n")],
  },
  {
    id: "names: ignorable characters in properties and titles",
    files: [
      text("tasks.csv", "Name,Sta­tus,Due​,Own‍er,﻿Notes\nWrite,Open,2026-01-02,Ada,one\nShip,Done,2026-02-03,Grace,two\n"),
      text("page.md", "---\ntitle: \"Zero​width\"\ntags: [\"a­b\"]\n---\n\nBody\n"),
    ],
  },
  {
    id: "entities: named, numeric and unknown",
    files: [
      text("entities.md", "&copy; &nbsp; &ThickSpace; &NotNestedGreaterGreater; &amp; &#x1F600; &#0; &bogus; &AElig\n"),
      text("entities.html", "<p>&copy;&nbsp;&hellip;&ThickSpace;&notin;&AElig &lt;b&gt; &#xD800; &bogus;</p>"),
    ],
  },
  {
    // Exact duplicates are all refused, in an order that mustn't depend on the host (Node sorted them with Buffer).
    id: "paths: the same path twice, with different and equal bytes",
    files: [text("dup.md", "b"), text("dup.md", "a"), text("dup.md", "ab"), text("same.md", "x"), text("same.md", "x"), text("ok.md", "fine")],
  },
  {
    id: "nesting: deep quotes, lists and elements",
    files: [
      text("quotes.md", `${"> ".repeat(150)}deep\n`),
      text("lists.md", Array.from({ length: 120 }, (_, i) => `${"  ".repeat(i)}- level ${i}`).join("\n") + "\n"),
      text("divs.html", `${"<div>".repeat(400)}deep${"</div>".repeat(400)}`),
      text("lists.html", `${"<ul><li>".repeat(200)}deep${"</li></ul>".repeat(200)}`),
      text("emphasis.md", `${"*".repeat(2_000)}x${"*".repeat(2_000)}\n`),
    ],
  },
];

const LONG = 200_000;
const table = `|${" a |".repeat(300)}\n|${"-|".repeat(300)}\n${"| x |\n".repeat(300)}\n`;
/**
 * The importer's adversarial regression inputs (packages/import/src/regressions.test.ts), run through the browser
 * host (import-check plan, section 3): each must give a reported fallback, as on Node, and never take the tab down.
 */
export const ADVERSARIAL_CASES: Case[] = [
  { id: "many wide tables on one small page", files: [text("t.md", table.repeat(20)), text("ok.md", "fine")] },
  {
    id: "a long reference URL and title repeated many times",
    files: [text("r.md", `[r]: https://e.com/${"a".repeat(LONG)}\n\n${"[r] ".repeat(3_000)}\n`), text("t.md", `[r]: https://e.com "${"t".repeat(LONG)}"\n\n${"[r] ".repeat(3_000)}\n`), text("ok.md", "fine")],
  },
  { id: "a long YAML string repeated through aliases", files: [text("y.md", `---\na: &a "${"x".repeat(LONG)}"\nb: [${Array(3_000).fill("*a").join(",")}]\n---\nbody\n`)] },
  { id: "paths too deep and too long", files: [text(`${"a/".repeat(20_000)}x.md`, "deep"), text(`${"b".repeat(1_025)}.md`, "long"), text(`${"c/".repeat(63)}ok.md`, "fits"), text("ok.md", "fine")] },
  { id: "one link's URL copied onto many text nodes", files: [text("l.md", `[${"**a** b ".repeat(1_000)}](https://e.com/${"x".repeat(LONG)})\n`), text("ok.md", "fine")] },
  { id: "prototype keys in front matter", clean: true, files: [text("p.md", "---\n__proto__: {polluted: true}\nm:\n  __proto__: {x: 1}\n---\nbody\n")] },
  { id: "a file and a folder of the same name", clean: true, files: [text("x.md", "file"), text("x.md/y.md", "child"), text("a.md/x.md", "child"), text("dir:a.md", "x")] },
];

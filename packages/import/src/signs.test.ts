import { growth } from "@workspace/export/workspace/testing";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { bracketedCell, Names } from "./brackets.ts";
import { linksLine } from "./check/markdown.ts";
import { dirname } from "./paths.ts";
import { checkReport } from "./check/report.ts";
import { importWith } from "./importer.ts";
import { readCsv } from "./readers/csv.ts";
import { readMarkdown } from "./readers/markdown.ts";
import { cutPlaces, Signs, withoutHiddenBlocks } from "./readers/signs.ts";
import { Reporter } from "./report.ts";
import { inlineHost } from "./inline-host.ts";
import type { Block, Inline, ProseMirrorJson } from "./types.ts";

// Links in double brackets, highlights, hidden notes and titled callouts (docs/design/guided-import.md; decision 0152).

const read = async (files: Record<string, string>) => {
  const bundle = await importWith(inlineHost, Object.entries(files).map(([path, text]) => ({ path, bytes: new TextEncoder().encode(text) })));
  const paths = new Map([...bundle.pages, ...bundle.databases, ...bundle.attachments].map((x) => [x.id, x.path]));
  const shown = (n: ProseMirrorJson): string => {
    const at = (key: string) => paths.get(String(n.attrs?.[key]));
    if (n.type === "text") return n.marks?.some((m) => m.type === "bold") ? `*${n.text}*` : n.text!;
    if (n.type === "hardBreak") return "\n";
    if (n.type === "mention") return `<${at("targetId")}>`;
    if (n.type === "pageLink") return `[page ${at("pageId")}]`;
    if (n.type === "file" || n.type === "image") return `[${n.type} ${at("attachmentId")}${n.attrs?.["alt"] ? ` ${String(n.attrs["alt"])}` : ""}]`;
    const inner = (n.content ?? []).map(shown);
    return n.type === "paragraph" || n.type === "heading" ? inner.join("") : n.type === "doc" ? inner.join("\n") : `${n.type}(${inner.join("/")})`;
  };
  const page = (path: string) => shown(bundle.pages.find((p) => p.path === path)!.doc);
  const changes = (path: string) => bundle.report.items.filter((i) => i.file === path && i.outcome !== "exact").map((i) => i.code);
  return { bundle, page, changes, links: bundle.report.links! };
};
/** One page's text read beside Plan.md, Notes/Ideas.md, pic.png and Tasks.csv. */
const beside = async (text: string, more: Record<string, string> = {}) => {
  const got = await read({ "p.md": text, "Plan.md": "# The plan", "Notes/Ideas.md": "# Ideas", "pic.png": "x", "Tasks.csv": "Name,Done\nA,yes\n", ...more });
  return { ...got, text: got.page("p.md"), codes: got.changes("p.md") };
};
const isPage = (path: string) => ({ kind: "page" as const, id: path, title: path, fragment: null });

describe("positive", () => {
  it("links names wherever words can be, and counts them", async () => {
    const { text, links } = await beside("# About [[Plan]]\n\nSee [[Plan]] and *[[Ideas]]*, [[Tasks]].\n\n> [[Notes]]\n\n- a [[Plan.md]]\n  - b [[Notes/Ideas]]\n\n| a |\n|---|\n| x [[Plan]] |\n");
    expect(text).toBe("About <Plan.md>\nSee <Plan.md> and <Notes/Ideas.md>, <Tasks.csv>.\nquote([page Notes])\nbulletList(listItem(a <Plan.md>/bulletList(listItem(b <Notes/Ideas.md>))))\ntable(tableRow(tableCell(a))/tableRow(tableCell(x <Plan.md>)))");
    expect(links).toEqual({ working: 8, broken: 0 });
  });

  it("makes a name alone on its line a page link, a file or a picture", async () => {
    const { text, codes } = await beside("[[Plan]]\n\n![[pic.png]]\n\n[[pic.png]]\n\n![[pic.png|A face|40x30]]\n\n![[pic.png|40]]\n\n![[Plan]]");
    expect(text).toBe("[page Plan.md]\n[image pic.png]\n[file pic.png]\n[image pic.png A face]\n[image pic.png]\n[page Plan.md]");
    expect(codes).toEqual(["image-size", "page-embedded"]);
  });

  it("finds a page by an alias, a folder by its name, and its index page", async () => {
    const { page } = await read({ "p.md": "[[front DOOR]]\n\n[[Second]]\n\n[[Handbook]]", "a.md": "---\naliases: [Front door, Other]\n---\nx", "b.md": "---\nalias: Second\n---\nx", "Handbook/index.md": "# All of it" });
    expect(page("p.md")).toBe("[page a.md]\n[page b.md]\n[page Handbook/index.md]");
  });

  it("reads highlights as bold and leaves hidden notes out, saying so", async () => {
    const { text, codes } = await beside("Some ==marked [[Plan]] **words**== here.%%secret%%\n\n%% a whole line %%\n\n%%\nsecret\n\n# Also secret\n%%\n\nEnd.");
    expect(text).toBe("Some *marked *<Plan.md>* words* here.\nEnd.");
    expect(codes).toEqual(expect.arrayContaining(["hidden-note", "highlight-as-bold"]));
    expect(JSON.stringify((await beside("a %%secret%%")).bundle)).not.toContain("secret");
  });

  it("leaves out a note in each form it's written in, wherever it stands", async () => {
    const shown = async (source: string) => {
      const { text, bundle } = await beside(source);
      expect(JSON.stringify(bundle), source).not.toContain("secret");
      return text;
    };
    for (const note of ["%%secret%%", "%%*secret* thing%%", "%%@bob secret%%", "%%#todo secret%%", "%%🚀 secret%%", "%%A secret%%", "%%a secret%%", "%%secret [[Plan]].%%", "%%secret 2026-12-24%%"]) expect(await shown(`foo ${note} bar`), note).toBe("foo  bar");
    for (const block of ["%%\nsecret %%", "%%\nsecret\n\n- secret\n%%", "%% secret 50%%", "%% secret\nsecret %%", "# %% secret %%", "%%\nsecret 50%%\nsecret\n%%"]) expect(await shown(`a\n\n${block}\n\nb`), block).toBe("a\nb");
    expect(await shown("> a\n>\n> %%\n> secret\n>\n> secret\n> %%\n>\n> b")).toBe("quote(a/b)");
    expect(await shown("- a\n\n  %%\n  secret\n  %%\n\n  b\n- c")).toBe("bulletList(listItem(a/b)/listItem(c))");
    expect(await shown("# Title %%secret%%\n\nx")).toBe("Title \nx");
  });

  it("makes a callout of a titled or folding quote, its title first", async () => {
    const { text, codes } = await beside("> [!warning] Mind **the** [[Plan]]\n> Then [[Ideas]].\n\n> [!info]-\n> Folded.\n\n> [!bug]\n> Plain.\n\n> [!tip] Only a title");
    expect(text).toBe("callout(*Mind the *<Plan.md>/Then <Notes/Ideas.md>.)\ncallout(Folded.)\ncallout(Plain.)\ncallout(*Only a title*)");
    expect(codes).toContain("callout-title");
    // A title may start with anything: its line is still the title.
    for (const [title, seen] of [["**Do not** deploy", "*Do not deploy*"], ["`code` x", "*code x*"], ["[[Plan]] news", "<Plan.md>* news*"], ["==Hot== title", "*Hot title*"]]) {
      const got = await beside(`> [!warning] ${title}\n> Ask first.`);
      expect(got.text.replaceAll("**", ""), title).toBe(`callout(${seen}/Ask first.)`);
      expect(got.codes, title).toContain("callout-title");
    }
    expect((await beside("> [!NOTE]\\\n> **x** y")).text).toBe("callout(*x* y)");
  });

  it("puts the links in the report, ahead of the rest", async () => {
    const { bundle } = await beside("[[Plan]] and [[Ideas]] and [[Nope]] and [x](gone.md)");
    expect(checkReport(bundle).summary.links).toEqual({ working: 2, broken: 2 });
    expect(linksLine({ working: 412, broken: 18 })).toBe("412 of 430 links between pages work. 18 don't. They're under “links” below.");
    expect(linksLine({ working: 1, broken: 1 })).toBe("1 of 2 links between pages works. 1 doesn't. It's under “links” below.");
    expect(linksLine({ working: 1200, broken: 0 })).toBe("All 1,200 links between pages work.");
  });

  it("reads a table cell holding only a name as the name, in its raw text too", () => {
    const { rows, report } = readCsv("Name,Page\nA,[[Projects/Launch plan]]\nB, [[Plan|the plan]] \nC,see [[Plan]]\n", "t.csv");
    expect(rows.map((r) => [r.values[1], r.raw[1]])).toEqual([["Projects/Launch plan", "Projects/Launch plan"], ["the plan", "the plan"], ["see [[Plan]]", "see [[Plan]]"]]);
    expect(report.find((i) => i.construct === "csv-brackets")).toMatchObject({ count: 2, outcome: "approximate", sampleLines: [2, 3], preserved: ["[[Projects/Launch plan]]", "[[Plan|the plan]]"] });
    // What one file can't know to be a path or a part stays whole, and a picture's size isn't its name.
    expect(["[[C#]]", "[[and/or]]", "[[Q1#Dates]]", "[[1,2]]", "[[Plan.md]]", "[[pic.png|100]]", "[[Q1|100]]"].map(bracketedCell)).toEqual(["C#", "and/or", "Q1#Dates", "1,2", "Plan", "pic.png", "100"]);
  });
});

describe("negative", () => {
  it("keeps a name that means nothing as written, and lists it", async () => {
    const { text, bundle, links } = await beside("See [[Nope]], [[1, 2]] and ![[gone.png]].");
    expect(text).toBe("See [[Nope]], [[1, 2]] and ![[gone.png]].");
    expect(bundle.report.items.find((i) => i.code === "bracket-link-unknown")).toMatchObject({ count: 3, preserved: ["[[Nope]]", "[[1, 2]]", "![[gone.png]]"] });
    // A missing picture is reported, but it was no link between pages.
    expect(links).toEqual({ working: 0, broken: 2 });
  });

  it("doesn't guess between files with one name, but takes the one beside", async () => {
    const files = { "A/Same.md": "# A", "B/Same.md": "# B", "A/p.md": "[[Same]]", "q.md": "[[Same]]", "r.md": "[[B/Same]]" };
    const { page, bundle } = await read(files);
    expect([page("A/p.md"), page("q.md"), page("r.md")]).toEqual(["[page A/Same.md]", "[[Same]]", "[page B/Same.md]"]);
    expect(bundle.report.items.find((i) => i.code === "bracket-link-several")!.preserved).toEqual(["[[Same]]: A/Same.md, B/Same.md"]);
    const twice = await read({ "p.md": "[[X]]", "a.md": "---\naliases: X\n---\na", "b.md": "---\naliases: X\n---\nb" });
    expect(twice.page("p.md")).toBe("[[X]]");
  });

  it("leaves signs in code, escaped, or in an ordinary link's words", async () => {
    const same = ["`[[Plan]]` and `==x==` and `%%x%%`", "```\n[[Plan]]\n%%\nx\n%%\n```", "\\[[Plan]] \\==x== \\%%x%%"];
    for (const source of same) {
      const { text, bundle } = await beside(source);
      expect(text, source).toBe(pageOf(source, true));
      expect(bundle.report.links, source).toEqual({ working: 0, broken: 0 });
    }
    expect((await beside("[[Plan]](https://e.com) and [see [[Plan]] now](https://e.com)")).text).toBe("[Plan] and see [[Plan]] now");
    expect((await beside("\\![[Plan]]")).text).toBe("!<Plan.md>");
  });

  it("leaves ordinary prose alone", async () => {
    for (const source of [
      "if a == b and c == d", "a==b && c==d", "x ==", "== title ==", "==", "a === b === c",
      "100%% of 50%%", "100 %% of 50 %%", "use %%d or %%s", "for %%i in (%%j)", "Use %% to print %", "Use %%d for a percent, as in 50%%.", "Write %%s to print %s, and 100%% for 100%.", "if x[0]==\"a\" or x[1]==\"b\" then", "f(x)==\"a\" and g(y)==\"b\"", "(a)==(b) and (c)==(d)", "x ==3 || y== 4", "Use \"==\" for equality, not \"==\" twice", "Use '==' or '=='", "The \"==\" sign, as in x==.", "an ==odd \"==\" sign", "The (==) operator differs from (===); (==) coerces.", "The $$ place and the $$ one", "see https://x.com/%%abc%%/y ok", "[a](https://x.com/%%20b%%)", "<https://x.com/(==abc==)/y>", "ahttps://x.com/(==abc==)/y", "a %% b\n\nc %% d",
      "costs $$ here", "10 ^2", "it's [![x]] odd", "[[]] [[ ]] [[a]", "[[a\nb]]", "[ [Plan] ]",
    ]) {
      const { text, codes } = await beside(source);
      expect(text, source).toBe(pageOf(source, true));
      expect(codes, source).toEqual([]);
    }
  });

  it("hides nothing between two notes, and nothing that may not be one", async () => {
    // Two notes that each start with words and end on their own line: the page between them stays.
    expect((await beside("%% note a\nprivate b\n%%\n\nVISIBLE\n\n%% note c\nprivate d\n%%")).text).toBe("VISIBLE");
    expect((await beside("%% A\n%% B\n%%\n\nVISIBLE\n\n%%\n%% C\n%%")).text).toBe("%% A\n\nVISIBLE\n%%\n");
    for (const source of [
      "%% note a\n\nprivate b\n%%\n\nVISIBLE\n\n%% note c\n\nprivate d\n%%",
      "%% a sign\n\nVISIBLE\n\n%%\nx\n%%",
      "%%\na\n%% VISIBLE\n\n%%",
      "> %%\n> a\n\nVISIBLE\n\n%%",
      "%% Rates\nGrowth was 50%%\nVISIBLE",
      "%% a %% VISIBLE\nb %%",
      "Text %%a note that\ncontinues\n%%\n\nVISIBLE\n\n%%\nx\n%%",
      "> Text %%a note that\n> continues\n> %%\n>\n> VISIBLE\n>\n> %%\n> x\n> %%",
      "%%\nrates 50 %%\nx\n%%\n\nVISIBLE\n\n%%\nnote\n%%",
      "words %% aside\n%%\n\nVISIBLE\n\n%%\nnote\n%%",
      "Write \"%%\" to print a percent, VISIBLE \"%%\" again.",
      "Use '%%' in printf, VISIBLE '%%' twice",
      "Use %%~nI for the name (VISIBLE %%~xI for the extension)",
      "copy \"%%~fA\" VISIBLE \"%%~nA.bak\"",
      "use %%(name)s VISIBLE \"%%(other)s\"",
      "path/%%{a}/VISIBLE/%%{b}",
      "x %%a (VISIBLE%%(other)s",
      "In a batch file, %%i%% is VISIBLE",
      "Progress: 100%% (was %%50) VISIBLE 20%% ok",
    ]) {
      const { text, codes } = await beside(source);
      expect(text, source).toContain("VISIBLE");
      expect(codes, source).toContain("hidden-note-kept");
      expect(text.match(/%%/g)?.length, source).toBe(source.match(/%%/g)!.length);
    }
  });

  it("never shows what may be a hidden note without saying so", async () => {
    for (const source of [
      "%%\nsecret, never closed", "foo %% secret %% bar", "word%%secret%%word", "| a |\n|---|\n| %% secret %% |", "> [!note] %% secret %%", "%%\n```\nsecret\n%%",
      "%%see https://a.b/c%%", "%% secret\n\nmore", "Use %% to print % and %% again", "x %%secret *a%% b*", "x %%-secret%% y", "%%(secret)%% y", "x %%\"secret\"%% y", "%%i think secret%% x", "foo %%e.g. secret%% bar", "x %%3 secrets%% y", "version 2 %% secret %%", "task %% secret call 555 1234 %%", "foo %% secret 50%% bar",
    ]) {
      const { codes } = await beside(source);
      expect(codes.filter((c) => c === "hidden-note-kept"), source).toHaveLength(1);
      expect(codes, source).not.toContain("hidden-note");
    }
  });

  it("says when a link, a hidden note, math, a label or a callout's kind stayed as text", async () => {
    const { text, codes } = await beside("| a | b |\n|---|---|\n| [[Plan|x]] | y |\n\n<p>[[Plan]]</p>\n\n%% not closed\n\n$$\nx\n$$\n\nwords ^my-line\n\n> [!nonsense] x");
    expect(text).toContain("[[Plan");
    expect(text).toContain("quote([!nonsense] x)");
    expect(new Set(codes)).toEqual(new Set(["bracket-link-not-read", "hidden-note-kept", "math-kept", "block-label-kept", "callout-unknown"]));
  });

  it("counts only links between pages: not web addresses, parts of the page, or files", async () => {
    const { links } = await beside("[a](https://e.com) [b](mailto:a@e.com) [c](#here) [d](gone.pdf) [e](pic.png) [[pic.png]] [[gone.pdf]] ![f](gone.png) [w](www.example.com)");
    expect(links).toEqual({ working: 0, broken: 0 });
    expect((await beside("[a](Plan.md) [b](gone.md#x) [c](gone) [[v1.2]]")).links).toEqual({ working: 1, broken: 3 });
    // A page's name can have a dot, and an unclear name isn't a file's when pages have it.
    expect((await beside("[[Node.js]] [[Vue.js]]")).links).toEqual({ working: 0, broken: 2 });
    expect((await beside("[[Node.js]] ![[a.png]]", { "x/Node.js.md": "a", "y/Node.js.md": "b", "x/a.png": "a", "y/a.png": "b" })).links).toEqual({ working: 0, broken: 1 });
    // One that can't be read where it stands, or is a picture's, doesn't work either.
    expect((await beside("[[Plan]]\n\n| a | b |\n|---|---|\n| [[Plan|x]] | y |")).links).toEqual({ working: 1, broken: 1 });
    expect((await beside("[![a](pic.png)](Plan.md)")).links).toEqual({ working: 0, broken: 1 });
  });

  it("counts no link as working on a page that couldn't be made", async () => {
    const wide = `|${"a|".repeat(100)}\n|${"-|".repeat(100)}\n${"|x|\n".repeat(900)}\n`;
    const { links, codes, bundle } = await beside(`[[Plan]] and [[Plan]]\n\n${wide.repeat(3)}`);
    if (!codes.includes("page-build-failed")) throw new Error(`the page was made, and this test needs one past the limit: ${codes.join()}`);
    expect(links).toEqual({ working: 0, broken: 0 });
    expect(bundle.report.items.filter((i) => i.file === "p.md" && i.construct === "link")).toEqual([]);
  });

  it("reports names in double brackets where none is read: fields, HTML, and among a cell's words", async () => {
    const { bundle, links } = await read({
      "a.md": "---\nup: [[Plan]]\nrel: \"[[Plan]] and [[Ideas]]\"\ntags: [x, y]\nmany: [[1, 2], [3]]\n---\nx",
      "b.html": "<h1>[[One]]</h1><ul><li>see [[Two]]</li></ul><table><tr><td>[[Three]]</td></tr></table><blockquote><p>[[Four]] [[ ]]</p></blockquote><pre>[[code]]</pre>",
      "c.csv": "N,V\nA,See [[Plan]]\nB,\"[[Plan]], [[Gone]]\"\n",
    });
    const kept = (file: string) => bundle.report.items.find((i) => i.file === file && i.code === "bracket-link-not-read")!.preserved;
    expect([kept("a.md"), kept("b.html"), kept("c.csv")]).toEqual([["[[Plan]]", "[[Plan]]", "[[Ideas]]"], ["[[One]]", "[[Two]]", "[[Three]]", "[[Four]]"], ["[[Plan]]", "[[Plan]]", "[[Gone]]"]]);
    expect(links).toEqual({ working: 0, broken: 10 });
  });

  it("counts a file no page shows as left out", async () => {
    const { bundle } = await beside("![[pic.png]]", { "spare.pdf": "x" });
    const of = (file: string) => bundle.report.items.find((i) => i.file === file)!;
    expect([of("pic.png").outcome, of("spare.pdf").outcome, of("spare.pdf").code]).toEqual(["exact", "skipped", "attachment-unused"]);
  });

  it("names no cell that is more than one name", () => {
    expect(["", "x", "[[a]] b", "[[a]], [[b]]", "[[]]", "[[ ]]", "[[a", "[a]", "[[a\nb]]"].map(bracketedCell)).toEqual(Array(9).fill(null));
    expect(linksLine(undefined)).toBeNull();
    expect(linksLine({ working: 0, broken: 0 })).toBeNull();
  });
});

/** A page's text as its blocks hold it, with or without the signs. */
function pageOf(source: string, plain: boolean): string {
  const inline = (i: Inline): string => (i.k === "text" ? i.text : i.k === "break" ? "\n" : i.k === "bracket" ? i.ordinary.map(inline).join("") : "");
  const block = (b: Block): string => (b.k === "code" ? `code(${b.text})` : "children" in b ? (b.children as (Block | Inline)[]).map((c) => (["text", "break", "image", "bracket"].includes(c.k) ? inline(c as Inline) : block(c as Block))).join("") : "");
  return readMarkdown(source, "p.md", plain).blocks.map(block).join("\n");
}

describe("edge cases", () => {
  it("finds names with dots, signs, accents, emoji and other capitals", async () => {
    const names = ["v1.2 notes", "C# tips", "Café déjà", "🚀 Launch", "a_b_c", "_index_", "R&D", "100% sure", "价格", "Bob's (old) list"];
    const files = Object.fromEntries(names.map((n) => [`${n}.md`, "x"]));
    const { page, links } = await read({ ...files, "p.md": names.map((n) => `- x [[${n}]]`).join("\n"), "q.md": names.map((n) => `- x [[${n.toUpperCase().normalize("NFD")}]]`).join("\n") });
    expect(links).toEqual({ working: names.length * 2, broken: 0 });
    for (const n of names) expect(page("p.md")).toContain(`<${n}.md>`);
  });

  it("finds a name after escapes, references and line ends in the same words", async () => {
    const { text } = await beside("> a \\* b &amp; c &copy; &nope; & d   \n>   e\\[ &#x1F600; [[Plan]] f &lt;\n> [[Ideas]]\r\n> g [[Plan]]");
    expect(text).toBe("quote(a * b & c © &nope; & d\ne[ 😀 <Plan.md> f <\n<Notes/Ideas.md>\r\ng <Plan.md>)");
  });

  it("tells files apart by capitals only when it must, and a page from a table and a folder of one name", async () => {
    const { page } = await read({ "Same.md": "x", "same.md": "y", "p.md": "[[same]]\n\n[[Same]]\n\n[[Work]]\n\n[[Work.csv]]", "Work.md": "x", "Work.csv": "a,b\n1,2\n", "Work/in.md": "x" });
    expect(page("p.md")).toBe("[page same.md]\n[page Same.md]\n[page Work.md]\n[page Work.csv]");
  });

  it("follows steps up a folder, but never out of the import", () => {
    const names = new Names();
    for (const p of ["Plan.md", "a/b/Deep.md", "a/Mid.md"]) names.add(p, "page", isPage(p));
    const at = (name: string, from: string) => {
      const got = names.look(name, from);
      return got !== null && "found" in got ? (got.found as { id: string }).id : got;
    };
    expect(at("../Mid", "a/b/Deep.md")).toBe("a/Mid.md");
    expect(at("../../Plan", "a/b/Deep.md")).toBe("Plan.md");
    expect(at("./Deep.md", "a/b/x.md")).toBe("a/b/Deep.md");
    expect(at("b\\Deep", "Plan.md")).toBe("a/b/Deep.md");
    expect(["", "/", "..", "b/", "x/Plan", "eep"].map((n) => at(n, "Plan.md"))).toEqual([null, null, null, null, null, null]);
  });

  it("links a page to itself, and keeps a part's name in the report", async () => {
    const { page, bundle } = await read({ "p.md": "on [[p]] and [[p#Part|there]] and [[#Part]]" });
    expect(page("p.md")).toBe("on <p.md> and <p.md> and [[#Part]]");
    expect(bundle.report.items.find((i) => i.code === "link-fragment")!.preserved).toEqual(["#Part|there"]);
  });

  it("names every word it leaves out, and keeps a file's", async () => {
    const { text, bundle } = await beside("a [[Plan#Dates|the dates]] ![[Plan|zzz]] [[Plan|two \\| parts]] [[Plan|The plan]]\n\n[[Plan|The plan]]\n\nsee [[pic.png|the face]]\n\n| x |\n|---|\n| [[Plan\\|cell]] |");
    expect(text).toContain("see the face (pic.png)");
    const kept = (code: string) => bundle.report.items.find((i) => i.code === code)?.preserved;
    expect([kept("link-fragment"), kept("page-embedded"), kept("link-words-left-out")]).toEqual([["#Dates|the dates"], ["zzz"], ["two | parts", "cell"]]);
  });

  it("tells signs from escapes, runs of signs, and signs that touch words", async () => {
    const shown = async (source: string) => (await beside(source)).text;
    expect(await shown("a \\\\[[Plan]] and \\\\\\[[Plan]]")).toBe("a \\<Plan.md> and \\[[Plan]]");
    expect(await shown("a ===b=== c")).toBe("a ===b=== c");
    expect(await shown("a \\==b== c")).toBe("a ==b== c");
    expect(await shown("a ==b == c")).toBe("a ==b == c");
    expect(await shown("a==b== c")).toBe("a==b== c");
    expect(await shown("a %%-b%% c")).toBe("a %%-b%% c");
    expect(await shown("a ==b<br>c== d")).toContain("==b");
  });

  it("reports a hidden note it couldn't take out, because it starts and ends in different places", async () => {
    const { text, codes } = await beside("x *%%not* so hidden%%");
    expect(text).toContain("hidden");
    expect(codes).toContain("hidden-note-kept");
  });

  it("counts each text once however it's cut, and keeps an empty paragraph that hid nothing", async () => {
    const { bundle } = await beside("a [[Plan]] b [[Plan]] c\n\n<b></b>");
    expect(bundle.report.items.find((i) => i.file === "p.md" && i.construct === "text")!.count).toBe(1);
    const both = (plain: boolean) => readMarkdown("a\n\n&#32;\n\nb", "p.md", plain).blocks.length;
    expect(both(false)).toBe(both(true));
    expect((await beside("[[Plan]](https://e.com) [[Plan]][x]\n\n[x]: https://e.com")).codes).not.toContain("bracket-link-not-read");
  });

  it("takes the page beside for an alias two pages have, and a path from its own folder before the top", async () => {
    const { page } = await read({
      "A/one.md": "---\naliases: X\n---\na", "B/two.md": "---\naliases: X\n---\nb", "A/p.md": "[[X]]", "q.md": "[[X]]",
      "sub/Plan.md": "x", "A/sub/Plan.md": "y", "A/r.md": "[[sub/Plan]]", "s.md": "[[sub/Plan]]",
    });
    expect(["A/p.md", "q.md", "A/r.md", "s.md"].map(page)).toEqual(["[page A/one.md]", "[[X]]", "[page A/sub/Plan.md]", "[page sub/Plan.md]"]);
  });

  it("stays quick, and lists only a few, when thousands of files share a name", async () => {
    const names = new Names();
    const paths = Array.from({ length: 5_000 }, (_, i) => `d${i}/Sub/Notes.md`);
    for (const p of paths) names.add(p, "page", isPage(p));
    const looking = (n: number) => {
      const some = new Names();
      for (const p of paths.slice(0, n)) some.add(p, "page", isPage(p));
      for (const p of paths.slice(0, n)) for (let i = 0; i < 10; i++) some.look("Notes", `${dirname(dirname(p))}/x.md`);
    };
    expect(growth(looking, 1_250)).toBeLessThan(8);
    expect(names.look("sub/notes", "x.md")).toMatchObject({ several: { length: 5 }, more: 4_995 });
    expect(names.look("Notes", "d7/Sub/x.md")).toEqual({ found: isPage("d7/Sub/Notes.md") });
  });

  it("matches signs only as pairs of two within a paragraph", async () => {
    expect((await beside("==a\n\nb== and ==c==d\n\n这是==重点==内容")).text).toBe("==a\nb== and ==c==d\n这是*重点*内容");
    expect((await beside("==a ==b==")).text).toBe("==a *b*");
    expect((await beside("%%\nnever closed\n\nshown")).text).toBe("%%\nnever closed\nshown");
    expect((await beside("[[Plan]]%%note%%")).text).toBe("[page Plan.md]");
    const hidden = await beside("a %%[[Plan]] and [[Secret]] $$x$$ $$y$$ ^label%% b");
    expect([hidden.links, hidden.codes, hidden.text]).toEqual([{ working: 0, broken: 0 }, ["hidden-note"], "a  b"]);
  });

  it("reads a highlight in quotation marks, and reports several doubtful signs of a paragraph once", async () => {
    expect((await beside("say \"==this==\" now")).text).toBe("say \"*this*\" now");
    const { bundle } = await beside("a %% b %% c %% d %% e\n\nf %% g %% h");
    expect(bundle.report.items.find((i) => i.code === "hidden-note-kept")).toMatchObject({ count: 2, sampleLines: [1, 3] });
  });

  it("finds what's inside a highlight it can't make, and reports the highlight", async () => {
    const { text, codes } = await beside("*a ==b* [[Plan]] c==");
    expect(text).toContain("<Plan.md>");
    expect(codes).toEqual(["highlight-kept"]);
    expect((await beside("==a [[Plan]] <b>b</b>==")).text).toContain("<Plan.md>");
  });

  it("reads nothing in a link's address or a picture's words", async () => {
    expect(await beside("[a](/u/(==b==))")).toMatchObject({ text: "a (/u/(==b==))", codes: ["link-unresolved"] });
    expect(await beside("![a ==b== c](pic.png)")).toMatchObject({ text: "[image pic.png a ==b== c]", codes: [] });
  });

  it("reads nothing in code written as HTML", async () => {
    for (const source of ["<pre>\n%%\nrule\n%%\n</pre>", "a <code>==x== [[Plan]] %%y%%</code> b", "a <kbd>==x==</kbd> ==y=="]) {
      const { text, codes } = await beside(source);
      expect(codes, source).not.toContain("hidden-note");
      expect(text, source).toMatch(/rule|==x==/);
    }
  });

  it("gives up on a text that doesn't match its source, instead of cutting it wrongly", () => {
    const decode = (r: string) => (r === "&amp;" ? "&" : r);
    expect(cutPlaces("a &amp; b", 0, "a & b", [7, 9], decode)).toEqual([3, 5]);
    expect(cutPlaces("a b", 0, "a c", [3], decode)).toBeNull();
    expect(cutPlaces("a &amp; b", 0, "a & b", [4], decode)).toBeNull();
    expect(cutPlaces("a &amp; b", 0, "a & b", [9], () => null)).toBeNull();
    expect(cutPlaces("\\*a", 0, "xa", [3], decode)).toBeNull();
    expect(cutPlaces("a  \n > b", 0, "a\nb", [7, 8], decode)).toEqual([2, 3]);
  });

  it("reads any text that uses none of the signs' meanings as it did before", () => {
    const bits = ["[[", "]]", "![[", "[", "]", "(", ")", "|", "\\", "&amp;", "&", ";", "*", "_", "**", "`", "~~", "word", " ", " ", "\n", "\n\n", "> ", "- ", "# ", "<b>", "</b>", "www.a.com", "x@y.com", "[a]: /u\n\n", "é", "😀", "\r\n", "[^1]", "\n| a | b |\n|---|---|\n| "];
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...bits), { maxLength: 40 }), (parts) => {
        const source = parts.join("");
        const settle = (blocks: readonly Block[]): unknown =>
          JSON.parse(JSON.stringify(blocks), (_, v: unknown) => {
            if (!Array.isArray(v)) return v;
            // An unlinked name is its ordinary text; neighbours with the same marks are one text, as the builder makes them.
            const out: Inline[] = [];
            for (const i of v.flatMap((x: Inline) => (x?.k === "bracket" ? x.ordinary : [x]))) {
              const last = out.at(-1);
              if (i?.k === "text" && last?.k === "text" && JSON.stringify([i.marks, i.link]) === JSON.stringify([last.marks, last.link])) out[out.length - 1] = { ...last, text: last.text + i.text };
              else out.push(i);
            }
            return out;
          });
        expect(settle(readMarkdown(source, "p.md").blocks)).toEqual(settle(readMarkdown(source, "p.md", true).blocks));
      }),
      { numRuns: 3_000 },
    );
  });

  // Measured as growth, in this process's CPU time: a slow or busy machine takes longer but grows the same.
  it("finds signs in linear time in files made of them", { timeout: 120_000 }, () => {
    const files: [string, number][] = [["[[a]] ", 4_000], ["==a", 100_000], ["%%a ", 100_000], ["%%\n", 100_000], ["[[", 200_000], ["a", 500_000], ["$$ ^abc\n", 50_000], ["\\", 300_000], ["\n> ", 100_000], ["*==a* ", 50_000], ["*==a [[b]]* ==", 20_000]];
    for (const [piece, times] of files) {
      const finding = (n: number) => {
        const source = `${piece === "a" ? "[[" : ""}${piece.repeat(n)}`;
        const position = { start: { line: 1, offset: 0 }, end: { offset: source.length } };
        const root = { type: "root", children: [{ type: "text", value: source, position }] };
        // The parser's own time isn't counted: it was slow on some of these before.
        const signs = new Signs(source, root, (r) => r);
        signs.split(root.children);
        signs.finish(new Reporter("p.md"));
        withoutHiddenBlocks(source, root);
      };
      expect(growth(finding, times / 4), piece).toBeLessThan(8);
    }
    const cutting = (n: number) => {
      const spaces = `a${" ".repeat(n)}[[x]]`;
      expect(cutPlaces(spaces, 0, spaces, [n + 1], (r) => r)).toEqual([n + 1]);
    };
    expect(growth(cutting, 125_000)).toBeLessThan(8);
  });

  it("asks the parser what a reference means only so often in a page, then leaves its links as text", async () => {
    // Each asks the parser once: unknown, and its own. 500 is a page's limit; a page after it starts again.
    const after = (n: number, name: string) => `${Array.from({ length: n }, (_, i) => `&${name}${i};`).join(" ")} [[x]]`;
    const { page } = await read({ "x.md": "x", "at.md": after(500, "qa"), "over.md": after(501, "qb"), "next.md": after(1, "qc"), "many.md": after(30_000, "qd") });
    expect(["at.md", "over.md", "next.md", "many.md"].map((p) => page(p).slice(-11))).toEqual([expect.stringMatching(/; <x\.md>$/), expect.stringMatching(/; \[\[x\]\]$/), expect.stringMatching(/; <x\.md>$/), expect.stringMatching(/; \[\[x\]\]$/)]);
    const paragraph = "[[a]] ".repeat(4_000);
    // And a paragraph with thousands of links, references and escapes, read whole.
    expect(readMarkdown(`${"x &amp; \\* ".repeat(4_000)}${paragraph}`, "p.md").blocks).toHaveLength(1);
  });
});

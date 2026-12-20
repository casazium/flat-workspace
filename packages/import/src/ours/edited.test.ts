import type { ExportPage } from "@workspace/export/workspace";
import { describe, expect, it } from "vitest";
import { keepIds, readEdited, resolvePath, withoutFrontMatter, type EditedContext } from "./edited.ts";

/**
 * A page someone edited after the export (docs/design/workspace-export.md, "Page text"): read from its Markdown,
 * links taken back to what they were, and unchanged blocks keeping their ids.
 */

const T = "2026-12-01T00:00:00.000Z";
const page = (id: string, title: string): ExportPage => ({ id, parentId: null, kind: "page", title, icon: null, sortKey: "a0", private: false, createdAt: T, updatedAt: T });
const ctx: EditedContext = {
  paths: new Map([
    ["p1", "Plans/index.md"],
    ["p2", "Plans/Q1.md"],
  ]),
  pages: new Map([
    ["p1", page("p1", "Plans")],
    ["p2", page("p2", "Q1")],
  ]),
  fileIds: new Set(["a_file000000000000"]),
  files: [{ attachment: { id: "a_file000000000000", pageId: "p2", name: "x.pdf", mediaType: "application/octet-stream", size: 3, sha256: "ab" }, path: "_files/ab/ab/x.pdf" }],
  people: new Set(["u_1"]),
};
const front = "---\nid: p2\ntitle: Q1\n---\n\n";

describe("positive", () => {
  it("reads links to pages and files, mentions of people and dates, and plain text", () => {
    const read = readEdited(`${front}[Plans](index.md)\n\nSee [Plans](index.md), [@One](fw-mention:user/u_1) on [2026-12-24](fw-mention:date/2026-12-24).\n\n[x.pdf](../_files/ab/ab/x.pdf)\n`, "Plans/Q1.md", null, ctx);
    expect(read.problem).toBeNull();
    const json = JSON.stringify(read.doc);
    expect(json).toContain('"type":"pageLink","attrs":{"id":');
    expect(json).toContain('"pageId":"p1"');
    expect(json).toContain('"kind":"page","targetId":"p1"');
    expect(json).toContain('"kind":"user","targetId":"u_1"');
    expect(json).toContain('"kind":"date","targetId":"2026-12-24"');
    expect(json).toContain('"attachmentId":"a_file000000000000"');
  });

  it("keeps blocks that match _exact whole, ids inside them too", () => {
    const exact = { type: "doc", content: [{ type: "paragraph", attrs: { id: "b_keep" }, content: [{ type: "text", text: "same" }] }, { type: "quote", attrs: { id: "b_q" }, content: [{ type: "paragraph", attrs: { id: "b_qp" }, content: [{ type: "text", text: "old" }] }] }] };
    const read = readEdited(`${front}same\n\n> new\n`, "Plans/Q1.md", exact, ctx);
    const [first, second] = (read.doc as unknown as { content: Array<{ attrs: { id: string } }> }).content;
    expect(first).toEqual(exact.content[0]);
    expect(second!.attrs.id).not.toBe("b_q");
  });
});

describe("negative", () => {
  it("writes a mention of someone the export doesn't name, and a link that leaves it, as text", () => {
    const read = readEdited(`${front}Hi [@Eve](fw-mention:user/u_eve), see [x](../../outside.md) and [bad](fw-mention:date/2026-13-40).\n`, "Plans/Q1.md", null, ctx);
    const json = JSON.stringify(read.doc);
    expect(json).not.toContain("u_eve");
    expect(json).not.toContain('"kind":"date"');
    expect(json).not.toContain('"kind":"page"');
    expect(read.lost.length).toBeGreaterThan(0);
  });

  it("takes back only http, https and mailto links, as any import does", () => {
    const read = readEdited(`${front}[a](javascript:alert(1)) [b](https://example.com) [c](fw-card:javascript:x)\n`, "Plans/Q1.md", null, ctx);
    const json = JSON.stringify(read.doc);
    expect(json).not.toContain("javascript");
    expect(json).toContain('"href":"https://example.com"');
  });

  it("says a page is unreadable, rather than guessing, when its text is past the reader's limits", () => {
    const read = readEdited(`${front}${"> ".repeat(500)}deep\n`, "Plans/Q1.md", null, ctx);
    expect(read.doc).toBeNull();
    expect(read.problem).not.toBeNull();
  });
});

describe("edge cases", () => {
  it("strips front matter, a byte-order mark and CRLF line ends, and nothing else", () => {
    expect(withoutFrontMatter("\uFEFF---\r\nid: x\r\n---\r\n\r\nBody\r\n")).toBe("\nBody\n");
    expect(withoutFrontMatter("No front matter")).toBe("No front matter");
    expect(withoutFrontMatter("---\nunclosed")).toBe("---\nunclosed");
    expect(withoutFrontMatter("---\nid: x\n---")).toBe("");
  });

  it("resolves a relative address against the page's folder, and refuses one that leaves the archive", () => {
    expect(resolvePath("Plans/Q1.md", "index.md")).toBe("Plans/index.md");
    expect(resolvePath("Plans/Q1.md", "../Tasks/Tasks.csv")).toBe("Tasks/Tasks.csv");
    expect(resolvePath("Plans/Q1.md", "./a%20b.md#part")).toBe("Plans/a b.md");
    expect(resolvePath("Q1.md", "../x.md")).toBeNull();
    expect(resolvePath("Q1.md", "/etc/passwd")).toBeNull();
    expect(resolvePath("Q1.md", "https://example.com")).toBeNull();
    expect(resolvePath("Q1.md", "#top")).toBeNull();
    expect(resolvePath("Q1.md", "%E0%A4%A")).toBeNull();
    expect(resolvePath("Q1.md", "Cafe\u0301.md")).toBe("Café.md");
  });

  it("matches blocks in order: a block that moved earlier gets a new id, not a stolen one", () => {
    const p = (id: string, text: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
    const exact = { type: "doc", content: [p("b_a", "A"), p("b_b", "B")] };
    const out = keepIds([p("n_1", "B"), p("n_2", "A")], exact);
    expect(out.map((b) => (b as unknown as { attrs: { id: string } }).attrs.id)).toEqual(["b_b", "n_2"]);
    expect(keepIds([p("n_1", "A")], null)).toEqual([p("n_1", "A")]);
    expect(keepIds([{ type: "nonsense" }], exact)).toEqual([{ type: "nonsense" }]);
  });

  it("reads an empty page as one empty paragraph", () => {
    const read = readEdited(front, "Plans/Q1.md", null, ctx);
    expect((read.doc as { content: unknown[] }).content).toHaveLength(1);
  });
});

import { describe, expect, it } from "vitest";
import { commentFromText, commentLength, commentMentions, commentSchema, commentText, commentToText, MAX_COMMENT_CHARS, MAX_COMMENT_PARAGRAPHS, parseComment } from "./comment.ts";
import { DocumentError } from "./validate.ts";

const p = (...content: object[]) => ({ type: "paragraph", content });
const text = (t: string, marks?: object[]) => (marks === undefined ? { type: "text", text: t } : { type: "text", text: t, marks });
const mention = (targetId: string, kind = "user") => ({ type: "mention", attrs: { kind, targetId } });
const doc = (...content: object[]) => ({ type: "doc", content });

describe("positive", () => {
  it("reads a comment with marks, a link, mentions and a line break, and gives it back as stored", () => {
    const json = doc(p(text("Ask "), mention("u_ada"), text(" about "), text("this", [{ type: "bold" }]), { type: "hardBreak" }, text("see "), text("docs", [{ type: "link", attrs: { href: "https://example.com" } }])), p(text("Thanks")));
    const parsed = parseComment(json);
    expect(parsed.toJSON()).toEqual(json);
    expect(commentText(parsed)).toBe("Ask @u_ada about this see docs Thanks");
    expect(commentText(parsed, (_k, id) => (id === "u_ada" ? "Ada" : id))).toBe("Ask @Ada about this see docs Thanks");
  });

  it("lists the people a comment mentions, each once, in order, and not pages or dates", () => {
    const parsed = parseComment(doc(p(mention("u_b"), text(" "), mention("p_x", "page"), mention("u_a"), mention("u_b"), mention("2026-12-11", "date"))));
    expect(commentMentions(parsed)).toEqual(["u_b", "u_a"]);
  });

  it("counts mentions and breaks as one character each", () => {
    expect(commentLength(parseComment(doc(p(text("ab"), mention("u_a"), { type: "hardBreak" }, text("c")))))).toBe(5);
  });

  it("turns stretches of plain text into mentions, and a comment back into them", () => {
    const draft = "Ask @Ada Lovelace\nand @Bo, @Bo";
    const mentions = [
      { from: 4, to: 17, kind: "user" as const, targetId: "u_ada" },
      { from: 22, to: 25, kind: "user" as const, targetId: "u_bo" },
      { from: 27, to: 30, kind: "user" as const, targetId: "u_other_bo" },
    ];
    const made = commentFromText(draft, mentions);
    expect(parseComment(made.toJSON()).toJSON()).toEqual(doc(p(text("Ask "), mention("u_ada")), p(text("and "), mention("u_bo"), text(", "), mention("u_other_bo"))));
    const names: Record<string, string> = { u_ada: "Ada Lovelace", u_bo: "Bo", u_other_bo: "Bo" };
    expect(commentToText(made, (_k, id) => names[id]!)).toEqual({ text: draft, mentions });
  });

  it("makes a comment from plain text, a paragraph per line", () => {
    const made = commentFromText("one\r\ntwo\n\nfour");
    expect(made.childCount).toBe(4);
    expect(parseComment(made.toJSON()).toJSON()).toEqual(made.toJSON());
    expect(commentText(made)).toBe("one two four");
  });
});

describe("negative", () => {
  it.each([
    ["not an object", "text"],
    ["an array", []],
    ["null", null],
    ["a page's blocks", doc({ type: "heading", attrs: { level: 1 }, content: [text("h")] })],
    ["an unknown node", doc(p({ type: "image", attrs: { attachmentId: "a" } }))],
    ["no paragraphs", doc()],
    ["a javascript link", doc(p(text("x", [{ type: "link", attrs: { href: "javascript:alert(1)" } }])))],
    ["a mention of an unknown kind", doc(p(mention("u_a", "team")))],
    ["a mention with no target", doc(p(mention(" ")))],
    ["a lone surrogate", doc(p(text("bad \ud800")))],
    ["marks on a mention", doc(p({ ...mention("u_a"), marks: [{ type: "bold" }] }))],
    ["another top node", p(text("x"))],
  ])("refuses %s", (_name, json) => {
    expect(() => parseComment(json)).toThrow(DocumentError);
  });

  it("refuses an empty comment, or one of only spaces and line breaks", () => {
    expect(() => parseComment(doc(p()))).toThrow(/empty/);
    expect(() => parseComment(doc(p(text("   ")), p({ type: "hardBreak" })))).toThrow(/empty/);
  });

  it("refuses nesting deep enough to overflow the parser", () => {
    let deep: object = text("x");
    for (let i = 0; i < 200; i++) deep = { type: "paragraph", content: [deep] };
    expect(() => parseComment(doc(deep))).toThrow(DocumentError);
  });
});

describe("edge cases", () => {
  it("keeps as text a mention over two lines, an empty one, or one inside another", () => {
    const at = (from: number, to: number) => ({ from, to, kind: "user" as const, targetId: "u_a" });
    expect(commentMentions(commentFromText("ab\ncd", [at(1, 4)]))).toEqual([]);
    expect(commentFromText("ab\ncd", [at(1, 4)]).textContent).toBe("abcd");
    expect(commentMentions(commentFromText("abcd", [at(1, 1), at(0, 99)]))).toEqual([]);
    const twice = commentFromText("abcd", [at(0, 3), { ...at(1, 4), targetId: "u_b" }]);
    expect([commentMentions(twice), twice.textContent]).toEqual([["u_a"], "d"]);
  });

  it("places mentions after lines that end in \\r\\n or \\r, and reads a line break as a line", () => {
    expect(commentMentions(commentFromText("a\r\n@B", [{ from: 3, to: 5, kind: "user", targetId: "u_b" }]))).toEqual(["u_b"]);
    expect(commentMentions(commentFromText("a\r@B", [{ from: 2, to: 4, kind: "user", targetId: "u_b" }]))).toEqual(["u_b"]);
    expect(commentToText(parseComment(doc(p(text("a"), { type: "hardBreak" }, mention("p_1", "page")))), (k, id) => `${k} ${id}`)).toEqual({ text: "a\n@page p_1", mentions: [{ from: 2, to: 11, kind: "page", targetId: "p_1" }] });
  });

  it("takes exactly MAX_COMMENT_CHARS characters and refuses one more", () => {
    expect(commentLength(parseComment(doc(p(text("x".repeat(MAX_COMMENT_CHARS))))))).toBe(MAX_COMMENT_CHARS);
    expect(() => parseComment(doc(p(text("x".repeat(MAX_COMMENT_CHARS - 1)), mention("u_a"), text("y"))))).toThrow(/at most/);
  });

  it("takes MAX_COMMENT_PARAGRAPHS paragraphs and refuses one more", () => {
    expect(parseComment(doc(...Array.from({ length: MAX_COMMENT_PARAGRAPHS }, () => p(text("x"))))).childCount).toBe(MAX_COMMENT_PARAGRAPHS);
    expect(() => parseComment(doc(...Array.from({ length: MAX_COMMENT_PARAGRAPHS + 1 }, () => p(text("x")))))).toThrow(/paragraphs/);
  });

  it("takes a comment that is only a mention, and Unicode text", () => {
    expect(commentText(parseComment(doc(p(mention("u_a")))))).toBe("@u_a");
    expect(commentText(parseComment(doc(p(text("日本語 👋🏽 café")))))).toBe("日本語 👋🏽 café");
  });

  it("keeps the page schema's marks and node specs, so the two agree", () => {
    expect(Object.keys(commentSchema.marks)).toEqual(["bold", "italic", "underline", "strike", "inlineCode", "link"]);
    expect(Object.keys(commentSchema.nodes)).toEqual(["doc", "paragraph", "text", "mention", "hardBreak"]);
    expect(commentSchema.nodes["paragraph"]!.spec.attrs).toEqual({});
  });

  it("drops attributes the format doesn't have, such as a block id", () => {
    expect(parseComment(doc({ type: "paragraph", attrs: { id: "b_1" }, content: [text("x")] })).toJSON()).toEqual(doc(p(text("x"))));
  });

  it("joins paragraphs with one space and drops empty ones from the text", () => {
    expect(commentText(commentFromText("\n a \n\n b \n"))).toBe("a b");
    expect(commentFromText("").childCount).toBe(1);
  });
});

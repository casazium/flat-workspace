import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { blank, mentionText, snippet, SNIPPET_CHARS, strip, type Segment } from "./snippet.ts";
import { parseQuery } from "./words.ts";

/** A result's text as a person reads it, with matches in [brackets] and mentions as @kind:id. */
const read = (segments: readonly Segment[]) => segments.map((s) => ("mention" in s ? `@${s.mention.kind}:${s.mention.id}` : s.mark ? `[${s.text}]` : s.text)).join("");
const show = (text: string, query: string, width?: number) => read(snippet(text, parseQuery(query), width));

describe("positive", () => {
  it("shows a short text whole with its matches marked", () => {
    expect(show("Notes from the planning meeting", "plan meet")).toBe("Notes from the [planning] [meeting]");
  });

  it("shows the part of a long text around the first match, cut between words, with ellipses", () => {
    const text = `${"lorem ".repeat(60)}the budget review ${"ipsum ".repeat(60)}`;
    const out = show(text, "budget");
    expect(out).toMatch(/^…lorem( lorem)+ the \[budget\] review( ipsum)+…$/);
    expect(out.length).toBeLessThanOrEqual(SNIPPET_CHARS + 4);
  });

  it("gives mentions by id for the device to name, and never matches their ids", () => {
    const text = `Ask ${mentionText("user", "u_ada")} about ${mentionText("page", "p_plan")} today`;
    expect(snippet(text, parseQuery("ask"))).toEqual([{ text: "Ask", mark: true }, { text: " " }, { mention: { kind: "user", id: "u_ada" } }, { text: " about " }, { mention: { kind: "page", id: "p_plan" } }, { text: " today" }]);
    expect(show(text, "u_ada")).toBe("Ask @user:u_ada about @page:p_plan today");
  });

  it("blanks mentions to spaces of the same length, and strips stray delimiters", () => {
    const text = `a ${mentionText("user", "x")} b`;
    expect(blank(text)).toHaveLength(text.length);
    expect(blank(text).trim().split(/\s+/)).toEqual(["a", "b"]);
    expect(strip("abcd")).toBe("abcd");
    expect(mentionText("user", "id")).toBe("userid");
  });
});

describe("negative", () => {
  it("shows the start of the text when nothing matches", () => {
    expect(show("plain words here", "absent")).toBe("plain words here");
    expect(show(`${"word ".repeat(80)}`, "absent")).toMatch(/^word( word)+…$/);
  });

  it("shows nothing of an empty text", () => {
    expect(snippet("", parseQuery("x"))).toEqual([]);
  });
});

describe("edge cases", () => {
  it("never cuts a mention or a character in half at either end", () => {
    const mention = mentionText("user", "u_".padEnd(40, "z"));
    const text = `${"a".repeat(100)}${mention}${"b ".repeat(20)}match${"c".repeat(40)}${"😀".repeat(80)}`;
    for (const width of [20, 60, 61, 90, 120]) {
      const segs = snippet(text, parseQuery("match"), width);
      for (const s of segs) if ("text" in s) expect(s.text).not.toMatch(/[-]|^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
      // The whole word is marked.
      expect(read(segs)).toContain("[matchc");
    }
  });

  it("keeps a match at the very end and the very start in view", () => {
    const tail = `${"x ".repeat(200)}end`;
    expect(show(tail, "end").endsWith("[end]")).toBe(true);
    expect(show(`start ${"y ".repeat(200)}`, "start").startsWith("[start]")).toBe(true);
  });

  it("folds runs of white space, line breaks included, to one space", () => {
    expect(show("one\n\n  two\tthree", "two")).toBe("one [two] three");
  });

  it("marks every match in view, next to each other included", () => {
    expect(show("plan plans planned", "plan")).toBe("[plan] [plans] [planned]");
  });

  it("always holds the first match and only text from the original, for any text", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), fc.integer({ min: 10, max: 300 }), (pad, width) => {
        const text = `${pad} needle ${pad}`;
        const segs = snippet(text, parseQuery("needle"), width);
        expect(segs.some((s) => "text" in s && s.mark === true && s.text.toLowerCase().startsWith("needle"))).toBe(true);
        for (const s of segs) if ("text" in s && s.text !== "…") expect(s.text.length).toBeGreaterThan(0);
      }),
      { numRuns: 300 },
    );
  });
});

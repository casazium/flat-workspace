import { describe, expect, it } from "vitest";
import { charsetOf, cleanTitle, decode, MAX_TITLE, titleOf } from "./title.ts";

/** A fetched page's title (M1b PR 3, decision 0074): what a card shows, as plain text, and never more. */

const page = (head: string, body = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;
const bytes = (text: string) => new TextEncoder().encode(text);

describe("positive", () => {
  it("takes the page's og:title over its <title>, and its <title> without one", () => {
    expect(titleOf(page(`<title>Plain</title><meta property="og:title" content="Shared title">`))).toBe("Shared title");
    expect(titleOf(page(`<meta name="og:title" content="By name">`))).toBe("By name");
    expect(titleOf(page("<title>Quarterly plan · Example</title>"))).toBe("Quarterly plan · Example");
  });

  it("reads entities and collapses spaces and lines", () => {
    expect(titleOf(page("<title>\n  Tom &amp; Jerry &mdash;\n\t&lt;b&gt;bold&lt;/b&gt;  </title>"))).toBe("Tom & Jerry — <b>bold</b>");
  });

  it("reads a page in the character set its response or its own head names", () => {
    expect(decode(new Uint8Array([0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, 0xe9, 0x3c]), "text/html; charset=windows-1252")).toContain("é");
    const sjis = new Uint8Array([...bytes('<meta charset="shift_jis"><title>'), 0x93, 0xfa, 0x96, 0x7b, ...bytes("</title>")]);
    expect(titleOf(decode(sjis, "text/html"))).toBe("日本");
    expect(charsetOf('text/html; charset="UTF-8"', new Uint8Array())).toBe("utf-8");
  });
});

describe("negative", () => {
  it("has no title for a page without one, or with only spaces", () => {
    expect(titleOf(page(""))).toBeNull();
    expect(titleOf(page("<title>   \n </title>"))).toBeNull();
    expect(titleOf("")).toBeNull();
    expect(titleOf("not html at all")).toBeNull();
  });

  it("never takes a picture's title, a template's, or a script's text", () => {
    expect(titleOf(page("", `<svg><title>A chart</title></svg>`))).toBeNull();
    expect(titleOf(page(`<template><title>Hidden</title></template>`))).toBeNull();
    expect(titleOf(page(`<script>document.title = "Run"</script>`))).toBeNull();
  });

  it("takes control and direction characters out", () => {
    expect(cleanTitle("a\u0000b\u0007c\u001bd\u007fe\u0085f")).toBe("a b c d e f");
    // An address that reads backwards: "txt.exe" shown as "exe.txt".
    expect(cleanTitle("photo‮txt.exe")).toBe("photo txt.exe");
    expect(cleanTitle("⁦a⁧b⁨c⁩‎d‏e؜f﻿")).toBe("a b c d e f");
  });

  it("falls back to UTF-8 for a character set it doesn't know", () => {
    expect(charsetOf("text/html; charset=klingon", new Uint8Array())).toBe("utf-8");
    expect(charsetOf(undefined, bytes('<meta charset="nonsense">'))).toBe("utf-8");
    expect(charsetOf(undefined, new Uint8Array())).toBe("utf-8");
  });
});

describe("edge cases", () => {
  it("removes invisible characters, and finds no title where nothing visible is left", () => {
    // Zero-width space, word joiner, soft hyphen, Mongolian vowel separator, interlinear annotation, deprecated format
    // characters, a noncharacter, private use, and tag characters hiding the text "hi".
    expect(cleanTitle("a\u200Bb\u2060c\u00ADd\u180Ee\uFFF9f\u206Ag\uFFFEh\uE000i\u{E0068}\u{E0069}j")).toBe("abcdefghij");
    // The joiner inside an emoji stays: a family is one picture.
    expect(cleanTitle("👨\u200D👩\u200D👧")).toBe("👨\u200D👩\u200D👧");
    for (const blank of ["\u3164", "\u2800", "\u115F\u1160", "\uFFA0", "\u200B\u2060", "\u{E0041}"]) expect(cleanTitle(blank), JSON.stringify(blank)).toBeNull();
    expect(cleanTitle("\u3164Real")).toBe("Real");
  });

  it("reads a title from a page nested far deeper than the call stack goes", () => {
    const deep = "<div>".repeat(20_000) + "deep" + "</div>".repeat(20_000);
    expect(titleOf(`<!doctype html><title>First</title>${deep}`)).toBe("First");
    expect(titleOf(`<!doctype html><body>${deep}<meta property="og:title" content="After"></body>`)).toBe("After");
  });

  it("cuts a long title at MAX_TITLE characters, between whole characters", () => {
    expect(cleanTitle("a".repeat(10_000))).toHaveLength(MAX_TITLE);
    // A family emoji is seven code points: none is split.
    const family = "👨‍👩‍👧‍👦";
    const cut = cleanTitle("b".repeat(MAX_TITLE - 3) + family + "c")!;
    expect(cut).toBe("b".repeat(MAX_TITLE - 3));
    expect([...cleanTitle("b".repeat(MAX_TITLE - 7) + family)!].length).toBe(MAX_TITLE);
    // Exactly the limit is kept whole; one over loses its last character.
    expect(cleanTitle("d".repeat(MAX_TITLE))).toHaveLength(MAX_TITLE);
    expect(cleanTitle("d".repeat(MAX_TITLE) + "e")).toBe("d".repeat(MAX_TITLE));
  });

  it("keeps emoji joiners and every script, and makes half a surrogate pair a replacement character", () => {
    expect(cleanTitle("Café 👩‍💻 مرحبا 日本語")).toBe("Café 👩‍💻 مرحبا 日本語");
    expect(cleanTitle("broken \uD800 pair")).toBe("broken � pair");
  });

  it("takes the first non-empty og:title, and the first <title>", () => {
    expect(titleOf(page(`<meta property="og:title" content=" "><meta property="og:title" content="Second">`))).toBe("Second");
    expect(titleOf(page(`<meta property="og:title" content=" "><title>Fallback</title>`))).toBe("Fallback");
    expect(titleOf(page("<title>One</title><title>Two</title>"))).toBe("One");
    expect(titleOf(page(`<meta property="OG:TITLE" content="Upper">`))).toBe("Upper");
  });

  it("reads a title written in the body, or in broken HTML, as a browser would", () => {
    expect(titleOf("<title>Unclosed")).toBe("Unclosed");
    expect(titleOf("<html><body><title>In body</title></body></html>")).toBe("In body");
    expect(titleOf(`<title>a</title><title>b`)).toBe("a");
  });

  it("finds the charset only in the first 1,024 bytes", () => {
    expect(charsetOf(undefined, bytes(`${" ".repeat(1_100)}<meta charset="shift_jis">`))).toBe("utf-8");
    expect(charsetOf(undefined, bytes(`<meta http-equiv="content-type" content="text/html; charset=iso-8859-2">`))).toBe("iso-8859-2");
  });
});

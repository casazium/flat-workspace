import { describe, expect, it } from "vitest";
import { isSafeUrl, linkHref } from "./url.ts";

describe("isSafeUrl", () => {
  describe("positive", () => {
    it.each([["https://example.com"], ["http://example.com/a?b=c#d"], ["mailto:team@example.com"], ["HTTPS://EXAMPLE.COM"]])(
      "accepts %s",
      (url) => {
        expect(isSafeUrl(url)).toBe(true);
      },
    );
  });

  describe("negative", () => {
    it.each([
      ["javascript:alert(1)"],
      ["JavaScript:alert(1)"],
      ["java\tscript:alert(1)"],
      ["data:text/html,<script>1</script>"],
      ["vbscript:x"],
      ["file:///etc/passwd"],
      ["/relative/path"],
      ["example.com"],
      [""],
      [" https://example.com"],
      ["https://example.com "],
      ["http://"],
      [null],
      [undefined],
      [42],
    ])("rejects %j", (url) => {
      expect(isSafeUrl(url)).toBe(false);
    });
  });

  describe("edge cases", () => {
    it.each([
      ["https://münchen.de", "IDN host in Unicode"],
      ["https://xn--mnchen-3ya.de", "IDN host in punycode"],
      ["http://[::1]:8080/x", "IPv6 literal with port"],
      ["https://[2001:db8::1]/", "IPv6 literal"],
      ["http://127.0.0.1", "IPv4 literal"],
      ["http://localhost", "single-label host"],
      ["https://e.com:65535", "maximum port"],
      ["MAILTO:team@example.com", "uppercase mailto scheme"],
      ["mailto:a.b+tag@d.co", "mailto with dots and plus"],
      ["HtTpS://e.com", "mixed-case scheme"],
      ["https://example.com/é?q=😀#ü", "Unicode and emoji in path, query and fragment"],
      ["https://e.com/a@b?x=c@d#@e", "@ in path, query and fragment (not userinfo)"],
    ])("accepts %s (%s)", (url) => {
      expect(isSafeUrl(url)).toBe(true);
    });

    it.each([
      ["http://[::1", "unterminated IPv6 literal"],
      ["https://e.com:65536", "port just over the maximum"],
      ["https://exa mple.com", "space inside the host"],
      ["https://e.com\t", "trailing tab"],
      ["https://e.com\n", "trailing newline"],
      ["\u00a0https://e.com", "leading no-break space"],
      ["\u200bhttps://e.com", "leading zero-width space"],
      ["//e.com", "protocol-relative"],
      ["javascript://x", "javascript with slashes"],
      ["blob:https://e.com/x", "blob URL"],
      ["ws://e.com", "websocket"],
      ["https:///e.com", "three slashes"],
    ])("rejects %j (%s)", (url) => {
      expect(isSafeUrl(url)).toBe(false);
    });

    it("accepts a 10,000-character URL (there is no length limit)", () => {
      const url = `https://example.com/${"a".repeat(10_000 - "https://example.com/".length)}`;
      expect(url).toHaveLength(10_000);
      expect(isSafeUrl(url)).toBe(true);
    });

    it("rejects String objects and arrays even when they stringify to a safe URL", () => {
      expect(isSafeUrl(new String("https://e.com"))).toBe(false);
      expect(isSafeUrl(["https://e.com"])).toBe(false);
      expect(isSafeUrl({ toString: () => "https://e.com" })).toBe(false);
    });

    it.each([
      ["https://user:pass@example.com"],
      ["https://user@example.com"],
      ["https://:pass@example.com"],
      ["https://@example.com"],
      ["https://:@example.com"],
      ["https://bank.example@evil.example"],
      ["https://javascript:alert(1)@e.com"],
    ])("rejects embedded credentials in %j", (url) => {
      expect(isSafeUrl(url)).toBe(false);
    });

    it.each([["https:example.com"], ["http:example.com"], ["https:/e.com"], ["https:\\\\e.com"], ["https:\\e.com"], ["https://e.com\\x"]])(
      "rejects the non-canonical or backslash form %j",
      (url) => {
        expect(isSafeUrl(url)).toBe(false);
      },
    );

    it.each([
      ["ht\ttps://e.com"],
      ["https://exa\nmple.com"],
      ["mai\nlto:a@b.co"],
      ["https://e.com/\u0000"],
      ["https://e.com/\u001f"],
      ["https://e.com/\u007f"],
      ["https://e.com/\r"],
    ])("rejects the control character in %j", (url) => {
      expect(isSafeUrl(url)).toBe(false);
    });

    it.each([
      ["\u200b"],
      ["\u200c"],
      ["\u200d"],
      ["\u200e"],
      ["\u200f"],
      ["\u2028"],
      ["\u2029"],
      ["\u202e"],
      ["\u2060"],
      ["\ufeff"],
      ["\u00a0"],
      ["\u3000"],
    ])("rejects the invisible or whitespace character %j inside a URL", (ch) => {
      expect(isSafeUrl(`https://e.com/a${ch}b`)).toBe(false);
      expect(isSafeUrl(`https://e.com${ch}`)).toBe(false);
    });

    it.each([
      ["mailto:"],
      ["mailto:a"],
      ["mailto:@b.co"],
      ["mailto:a@"],
      ["mailto:a@b@c.co"],
      ["mailto:javascript:alert(1)"],
      ["mailto:javascript:alert(1)@e.com"],
      ["mailto:a@b.co?subject=hi there"],
    ])("rejects the mailto URL %j without exactly one plain address", (url) => {
      expect(isSafeUrl(url)).toBe(false);
    });

    it("gives the same answer on repeated calls (no hidden state)", () => {
      const results = Array.from({ length: 3 }, () => [isSafeUrl("https://e.com"), isSafeUrl("javascript:x")]);
      expect(results).toEqual([
        [true, false],
        [true, false],
        [true, false],
      ]);
    });
  });
});

describe("linkHref", () => {
  describe("positive", () => {
    it.each([
      ["https://example.com/a?b#c", "https://example.com/a?b#c"],
      ["example.com", "https://example.com"],
      ["docs.example.co.uk/a/b?x=1", "https://docs.example.co.uk/a/b?x=1"],
      ["ada@example.com", "mailto:ada@example.com"],
      ["mailto:ada@example.com", "mailto:ada@example.com"],
      ["  http://e.com  ", "http://e.com"],
    ])("takes %j as %j", (typed, href) => expect(linkHref(typed)).toBe(href));
  });
  describe("negative", () => {
    it.each(["", "   ", "javascript:alert(1)", "data:text/html,x", "ftp://e.com", "two words", "notaurl", "https://user:pw@e.com", "a@b", "file:///etc/passwd"])("refuses %j", (typed) => expect(linkHref(typed)).toBeNull());
  });
  describe("edge cases", () => {
    it.each([
      ["localhost:3000", null],
      ["e.com:8080/x", "https://e.com:8080/x"],
      ["münchen.de", "https://münchen.de"],
      ["e.c", null],
      ["JavaScript:alert(1)", null],
      ["e.com/\u0000", null],
    ])("takes %j as %j", (typed, href) => expect(linkHref(typed)).toBe(href));
  });
});

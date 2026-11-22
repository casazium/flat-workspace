import { describe, expect, it } from "vitest";
import { isSafeUrl } from "./url.ts";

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
});

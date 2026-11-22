import { describe, expect, it } from "vitest";
import { audit, classify, hasException, isBlocked, MAX_DEPTH } from "./index.ts";

describe("hasException", () => {
  describe("positive", () => {
    it("matches an exact name", () => {
      expect(hasException("lightningcss", { lightningcss: "0004" })).toBe(true);
    });

    it("matches by prefix when the key ends in *", () => {
      const ex = { "lightningcss*": "0004" };
      expect(hasException("lightningcss", ex)).toBe(true);
      expect(hasException("lightningcss-darwin-arm64", ex)).toBe(true);
      expect(hasException("lightningcss-linux-x64-gnu", ex)).toBe(true);
    });
  });

  describe("negative", () => {
    it("doesn't match other names, partial exact keys, or a bare *", () => {
      expect(hasException("lightningcss-x", { lightningcss: "0004" })).toBe(false);
      expect(hasException("css-lightning", { "lightningcss*": "0004" })).toBe(false);
      expect(hasException("anything", { "*": "nope" })).toBe(false);
      expect(hasException("x", {})).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("matches a prefix key against a name equal to the prefix, and against the bare prefix with a trailing slash", () => {
      expect(hasException("a", { "a*": "r" })).toBe(true);
      expect(hasException("@scope/", { "@scope/*": "r" })).toBe(true);
      expect(hasException("@scope/pkg", { "@scope/*": "r" })).toBe(true);
      expect(hasException("@scopex/pkg", { "@scope/*": "r" })).toBe(false);
    });

    it("treats a ** key as a prefix match on a literal *", () => {
      expect(hasException("*star", { "**": "r" })).toBe(true);
      expect(hasException("star", { "**": "r" })).toBe(false);
    });

    it("lets an empty-string key match only an empty name", () => {
      expect(hasException("", { "": "r" })).toBe(true);
      expect(hasException("a", { "": "r" })).toBe(false);
      expect(hasException("", { "*": "r" })).toBe(false);
    });

    it("compares names case-sensitively and without trimming", () => {
      expect(hasException("LightningCSS", { lightningcss: "r" })).toBe(false);
      expect(hasException("lightningcss ", { lightningcss: "r" })).toBe(false);
      expect(hasException(" lightningcss", { "lightningcss*": "r" })).toBe(false);
    });

    it("only considers own keys, not Object.prototype members", () => {
      expect(hasException("toString", {})).toBe(false);
      expect(hasException("constructor", {})).toBe(false);
    });

    it("finds a match that is the last of many keys", () => {
      const ex = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`pkg-${i}`, "r"]));
      expect(hasException("pkg-999", ex)).toBe(true);
      expect(hasException("pkg-1000", ex)).toBe(false);
    });
  });
});

describe("classify", () => {
  describe("positive", () => {
    it.each([
      ["MIT"],
      ["MIT-0"],
      ["Apache-2.0"],
      ["BSD-2-Clause"],
      ["BSD-3-Clause"],
      ["ISC"],
      ["0BSD"],
      ["PostgreSQL"],
      ["Unlicense"],
      ["CC0-1.0"],
      ["BlueOak-1.0.0"],
    ])("allows %s", (id) => {
      expect(classify(id)).toBe("allow");
    });

    it.each([
      ["Apache 2.0"],
      ["Apache License 2.0"],
      ["BSD-3"],
      ["CC0"],
      ["The Unlicense"],
      ["MIT*"],
      ["  MIT  "],
    ])("normalizes the common spelling %j", (id) => {
      expect(classify(id)).toBe("allow");
    });

    it("allows an OR expression when either side is allowed", () => {
      expect(classify("(MIT OR GPL-3.0-only)")).toBe("allow");
      expect(classify("GPL-3.0-only OR Apache-2.0")).toBe("allow");
    });

    it("allows an AND expression when both sides are allowed", () => {
      expect(classify("MIT AND BSD-3-Clause")).toBe("allow");
    });

    it("sends MPL and LGPL to review", () => {
      expect(classify("MPL-2.0")).toBe("review");
      expect(classify("LGPL-2.1-only")).toBe("review");
      expect(classify("LGPL-3.0-or-later")).toBe("review");
    });

    it("prefers review over deny in an OR expression", () => {
      expect(classify("MPL-2.0 OR AGPL-3.0-only")).toBe("review");
    });
  });

  describe("negative", () => {
    it.each([["GPL-3.0-only"], ["AGPL-3.0-only"], ["SSPL-1.0"], ["BUSL-1.1"], ["FSL-1.1-MIT"], ["Elastic-2.0"]])(
      "denies %s",
      (id) => {
        expect(classify(id)).toBe("deny");
      },
    );

    it.each([["UNKNOWN"], ["UNLICENSED"], ["SEE LICENSE IN LICENSE.md"], ["Commercial"]])(
      "denies the unrecognized license %j",
      (id) => {
        expect(classify(id)).toBe("deny");
      },
    );

    it("denies an empty or blank expression", () => {
      expect(classify("")).toBe("deny");
      expect(classify("   ")).toBe("deny");
      expect(classify("()")).toBe("deny");
    });

    it("denies an AND expression when either side is denied", () => {
      expect(classify("MIT AND GPL-2.0-only")).toBe("deny");
    });

    it("denies an OR expression when no side is allowed", () => {
      expect(classify("GPL-2.0-only OR AGPL-3.0-only")).toBe("deny");
    });

    it("never allows a license with an exception clause outright", () => {
      expect(classify("Apache-2.0 WITH LLVM-exception")).toBe("review");
      expect(classify("GPL-2.0-only WITH Classpath-exception-2.0")).toBe("deny");
    });
  });

  describe("edge cases", () => {
    it("strips one pair of outer parentheses, with spaces inside", () => {
      expect(classify("( MIT )")).toBe("allow");
      expect(classify("  (MIT OR GPL-3.0-only)  ")).toBe("allow");
    });

    it("allows doubly parenthesized MIT", () => {
      expect(classify("((MIT))")).toBe("allow");
    });

    it("parses parenthesized groups anywhere in the expression", () => {
      expect(classify("(MIT OR Apache-2.0) AND BSD-3-Clause")).toBe("allow");
      expect(classify("MIT AND (Apache-2.0 OR GPL-3.0-only)")).toBe("allow");
      expect(classify("(MIT) AND (ISC)")).toBe("allow");
      expect(classify("(MIT OR GPL-3.0-only) AND (AGPL-3.0-only OR SSPL-1.0)")).toBe("deny");
      expect(classify("(MIT)AND(ISC)")).toBe("allow");
    });

    it("lets parentheses override AND-over-OR precedence", () => {
      expect(classify("GPL-3.0-only AND (MIT OR Apache-2.0)")).toBe("deny");
      expect(classify("(GPL-3.0-only AND MIT) OR Apache-2.0")).toBe("allow");
    });

    it("allows MIT nested in 200 parentheses", () => {
      expect(classify(`${"(".repeat(200)}MIT${")".repeat(200)}`)).toBe("allow");
    });

    it("allows nesting up to MAX_DEPTH and denies one level deeper instead of overflowing the stack", () => {
      expect(MAX_DEPTH).toBe(500);
      expect(classify(`${"(".repeat(MAX_DEPTH)}MIT${")".repeat(MAX_DEPTH)}`)).toBe("allow");
      expect(classify(`${"(".repeat(MAX_DEPTH + 1)}MIT${")".repeat(MAX_DEPTH + 1)}`)).toBe("deny");
      expect(classify(`${"(".repeat(100_000)}MIT${")".repeat(100_000)}`)).toBe("deny");
    });

    it("counts depth per nesting, not per group, so many sibling groups are fine", () => {
      expect(classify(Array(1000).fill("(MIT)").join(" AND "))).toBe("allow");
    });

    it("gives AND precedence over OR, as SPDX does", () => {
      expect(classify("GPL-3.0-only AND MIT OR Apache-2.0")).toBe("allow");
      expect(classify("MIT OR GPL-3.0-only AND ISC")).toBe("allow");
      expect(classify("GPL-3.0-only OR MIT AND AGPL-3.0-only")).toBe("deny");
    });

    it("binds WITH tighter than AND, so a following AND clause still counts", () => {
      expect(classify("MIT WITH Some-exception AND GPL-3.0-only")).toBe("deny");
      expect(classify("MIT WITH Some-exception AND ISC")).toBe("review");
    });

    it("binds WITH tighter than OR, so a plain allowed alternative wins", () => {
      expect(classify("MIT OR GPL-2.0-only WITH Classpath-exception-2.0")).toBe("allow");
      expect(classify("(MIT OR GPL-2.0-only) WITH Classpath-exception-2.0")).toBe("review");
    });

    it("resolves license ids and aliases case-insensitively", () => {
      expect(classify("mit")).toBe("allow");
      expect(classify("apache-2.0")).toBe("allow");
      expect(classify("apache 2.0")).toBe("allow");
      expect(classify("THE UNLICENSE")).toBe("allow");
      expect(classify("mpl-2.0")).toBe("review");
      expect(classify("lgpl-2.1-only")).toBe("review");
      expect(classify("gpl-3.0-only")).toBe("deny");
    });

    it("resolves spaced aliases inside larger expressions, in any case and spacing", () => {
      expect(classify("Apache 2.0 OR GPL-3.0-only")).toBe("allow");
      expect(classify("(Apache License 2.0) AND The Unlicense")).toBe("allow");
      expect(classify("apache   license\t2.0 AND MIT")).toBe("allow");
      expect(classify("Apache 2.0 AND GPL-3.0-only")).toBe("deny");
    });

    it("rewrites a spaced alias only when it stands alone as a token sequence", () => {
      expect(classify("XApache 2.0")).toBe("deny");
      expect(classify("Apache 2.0x")).toBe("deny");
      expect(classify("Apache 2.0.1")).toBe("deny");
    });

    it("matches operators case-insensitively", () => {
      expect(classify("GPL-3.0-only or MIT")).toBe("allow");
      expect(classify("MIT and GPL-3.0-only")).toBe("deny");
      expect(classify("MIT Or ISC")).toBe("allow");
      expect(classify("Apache-2.0 with LLVM-exception")).toBe("review");
    });

    it("tolerates extra spaces around OR and AND", () => {
      expect(classify("MIT   OR   Apache-2.0")).toBe("allow");
      expect(classify("GPL-3.0-only  OR  ISC")).toBe("allow");
      expect(classify("MIT  AND  GPL-3.0-only")).toBe("deny");
    });

    it("treats tabs and newlines as whitespace between tokens", () => {
      expect(classify("GPL-3.0-only\tOR\tMIT")).toBe("allow");
      expect(classify("GPL-3.0-only\nOR\r\nMIT")).toBe("allow");
      expect(classify("MIT\nAND\nGPL-3.0-only")).toBe("deny");
    });

    it("denies dangling or leading operators", () => {
      expect(classify("MIT OR")).toBe("deny");
      expect(classify("MIT OR   ")).toBe("deny");
      expect(classify("OR MIT")).toBe("deny");
      expect(classify("MIT AND")).toBe("deny");
      expect(classify("MIT WITH")).toBe("deny");
      expect(classify("WITH MIT")).toBe("deny");
    });

    it("denies an expression containing empty parentheses as unparseable, even beside an allowed id", () => {
      expect(classify("()")).toBe("deny");
      expect(classify("( )")).toBe("deny");
      expect(classify("MIT OR ()")).toBe("deny");
      expect(classify("MIT AND ()")).toBe("deny");
    });

    it("denies unbalanced parentheses", () => {
      expect(classify("(MIT")).toBe("deny");
      expect(classify("MIT)")).toBe("deny");
      expect(classify("((MIT)")).toBe("deny");
      expect(classify("(MIT))")).toBe("deny");
      expect(classify(")MIT(")).toBe("deny");
    });

    it("denies WITH without an exception id, or with an operator or parenthesis in its place", () => {
      expect(classify("MIT WITH")).toBe("deny");
      expect(classify("MIT WITH AND ISC")).toBe("deny");
      expect(classify("MIT WITH (x)")).toBe("deny");
      expect(classify("(MIT WITH) OR ISC")).toBe("deny");
      expect(classify("MIT WITH a WITH b")).toBe("deny");
    });

    it("denies two ids with no operator between them", () => {
      expect(classify("MIT ISC")).toBe("deny");
      expect(classify("(MIT) (ISC)")).toBe("deny");
      expect(classify("MIT OR OR ISC")).toBe("deny");
    });

    it("does not treat OR inside an id as an operator", () => {
      expect(classify("ORACLE")).toBe("deny");
      expect(classify("MIT-OR-GPL")).toBe("deny");
    });

    it("trims Unicode whitespace that String.prototype.trim knows, but not zero-width spaces", () => {
      expect(classify("\u00A0MIT\u3000")).toBe("allow");
      expect(classify("MIT\u200B")).toBe("deny");
      expect(classify("\uFF2D\uFF29\uFF34")).toBe("deny");
    });

    it("finds the one allowed id at the end of a 1,000-way OR", () => {
      expect(classify([...Array(999).fill("GPL-3.0-only"), "MIT"].join(" OR "))).toBe("allow");
      expect(classify([...Array(999).fill("MIT"), "GPL-3.0-only"].join(" AND "))).toBe("deny");
      expect(classify(Array(1000).fill("MIT").join(" AND "))).toBe("allow");
      expect(classify(Array(1000).fill("GPL-3.0-only").join(" OR "))).toBe("deny");
    });

    it("sends any id starting with LGPL- to review, but not a bare LGPL or other MPL versions", () => {
      expect(classify("LGPL-")).toBe("review");
      expect(classify("LGPL-whatever")).toBe("review");
      expect(classify("LGPL")).toBe("deny");
      expect(classify("MPL-1.1")).toBe("deny");
      expect(classify("MPL-2.0-no-copyleft-exception")).toBe("deny");
    });

    it("denies names of Object.prototype members rather than resolving them as aliases", () => {
      expect(classify("constructor")).toBe("deny");
      expect(classify("toString")).toBe("deny");
      expect(classify("__proto__")).toBe("deny");
    });

    it("resolves an alias written with surrounding whitespace", () => {
      expect(classify("  Apache License 2.0\t")).toBe("allow");
    });
  });
});

describe("isBlocked", () => {
  describe("positive", () => {
    it("blocks TipTap Pro packages", () => {
      expect(isBlocked("@tiptap-pro/extension-comments")).toBe(true);
    });
  });

  describe("negative", () => {
    it.each([["@tiptap/core"], ["tiptap-pro"], ["@tiptap/pro-utils"], ["react"]])("does not block %s", (name) => {
      expect(isBlocked(name)).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("blocks the bare scope with a slash and deep paths under it", () => {
      expect(isBlocked("@tiptap-pro/")).toBe(true);
      expect(isBlocked("@tiptap-pro/a/b")).toBe(true);
    });

    it("does not block the scope without a slash, a different case, or a leading space", () => {
      expect(isBlocked("@tiptap-pro")).toBe(false);
      expect(isBlocked("@TipTap-Pro/x")).toBe(false);
      expect(isBlocked(" @tiptap-pro/x")).toBe(false);
      expect(isBlocked("")).toBe(false);
    });
  });
});

describe("audit", () => {
  const report = {
    MIT: [{ name: "a", versions: ["1.0.0"], license: "MIT" }],
    "AGPL-3.0": [{ name: "b", versions: ["2.0.0"], license: "AGPL-3.0" }],
    "MPL-2.0": [{ name: "c", versions: ["3.0.0"], license: "MPL-2.0" }],
  };

  describe("positive", () => {
    it("returns nothing for an all-allowed report", () => {
      expect(audit({ MIT: report.MIT })).toEqual([]);
    });

    it("returns nothing for an empty report", () => {
      expect(audit({})).toEqual([]);
    });

    it("skips packages with a recorded exception", () => {
      expect(audit(report, { c: "docs/decisions/0002" }).map((v) => v.name)).toEqual(["b"]);
    });

    it("falls back to the group name when a package has no license field", () => {
      expect(audit({ MIT: [{ name: "d", versions: ["1.0.0"] }] })).toEqual([]);
    });
  });

  describe("negative", () => {
    it("reports denied and review packages, sorted by name", () => {
      expect(audit(report).map((v) => [v.name, v.verdict])).toEqual([
        ["b", "deny"],
        ["c", "review"],
      ]);
    });

    it("blocks TipTap Pro packages even when they declare MIT or have an exception", () => {
      const pro = {
        MIT: [
          { name: "@tiptap/core", versions: ["3.0.0"], license: "MIT" },
          { name: "@tiptap-pro/extension-comments", versions: ["3.0.0"], license: "MIT" },
        ],
      };
      const result = audit(pro, { "@tiptap-pro/extension-comments": "no" });
      expect(result.map((v) => [v.name, v.verdict])).toEqual([["@tiptap-pro/extension-comments", "blocked"]]);
    });

    it("never lets an exception cover a denied license", () => {
      expect(audit(report, { b: "docs/decisions/9999", "b*": "x" }).map((v) => v.name)).toEqual(["b", "c"]);
    });

    it("denies a package filed under an unknown group with no license field", () => {
      expect(audit({ UNKNOWN: [{ name: "e", versions: ["0.1.0"] }] })).toMatchObject([
        { name: "e", verdict: "deny", license: "UNKNOWN" },
      ]);
    });
  });

  describe("edge cases", () => {
    it("returns nothing for a group with no packages", () => {
      expect(audit({ "GPL-3.0-only": [] })).toEqual([]);
    });

    it("prefers an empty license field over the group name, and denies it", () => {
      expect(audit({ MIT: [{ name: "f", versions: ["1.0.0"], license: "" }] })).toEqual([
        { name: "f", versions: ["1.0.0"], license: "", verdict: "deny" },
      ]);
    });

    it("lets a package-level license override the group in either direction", () => {
      expect(audit({ "GPL-3.0-only": [{ name: "g", versions: ["1"], license: "MIT" }] })).toEqual([]);
      expect(audit({ MIT: [{ name: "h", versions: ["1"], license: "GPL-3.0-only" }] })).toMatchObject([
        { name: "h", verdict: "deny" },
      ]);
    });

    it("reports a blocked package as blocked, not denied, whatever its license", () => {
      expect(audit({ "GPL-3.0-only": [{ name: "@tiptap-pro/x", versions: [] }] })).toEqual([
        { name: "@tiptap-pro/x", versions: [], license: "GPL-3.0-only", verdict: "blocked" },
      ]);
    });

    it("excepts a review license by a prefix key", () => {
      expect(audit({ "MPL-2.0": [{ name: "lightningcss-darwin-arm64", versions: ["1"] }] }, { "lightningcss*": "r" })).toEqual([]);
    });

    it("reports a package that appears under two groups once per group", () => {
      const twice = { "MPL-2.0": [{ name: "c", versions: ["1"] }], "GPL-3.0-only": [{ name: "c", versions: ["2"] }] };
      expect(audit(twice).map((v) => [v.name, v.versions[0], v.verdict])).toEqual([
        ["c", "1", "review"],
        ["c", "2", "deny"],
      ]);
    });

    it("sorts by locale, so case does not put capitals first", () => {
      const pkgs = ["b", "B", "a", "@z/x", "Ä"].map((name) => ({ name, versions: ["1"] }));
      expect(audit({ "GPL-3.0-only": pkgs }).map((v) => v.name)).toEqual(["@z/x", "a", "Ä", "b", "B"]);
    });

    it("denies a WITH ... AND GPL expression even when the package has an exception", () => {
      const tainted = { "MIT WITH Some-exception AND GPL-3.0-only": [{ name: "z", versions: ["1"] }] };
      expect(audit(tainted, { z: "docs/decisions/0001-x.md" })).toEqual([
        { name: "z", versions: ["1"], license: "MIT WITH Some-exception AND GPL-3.0-only", verdict: "deny" },
      ]);
    });

    it("lets an exception cover a WITH expression whose base license is allowed", () => {
      expect(audit({ "Apache-2.0 WITH LLVM-exception": [{ name: "w", versions: ["1"] }] }, { w: "r" })).toEqual([]);
    });

    it("reports a deeply nested license as denied instead of throwing", () => {
      const deep = `${"(".repeat(10_000)}MIT${")".repeat(10_000)}`;
      expect(audit({ [deep]: [{ name: "d", versions: ["1"] }] }).map((v) => v.verdict)).toEqual(["deny"]);
    });

    it("does not mutate its inputs and gives the same answer twice", () => {
      const input = { "GPL-3.0-only": [{ name: "b", versions: ["1"] }, { name: "a", versions: ["1"] }] };
      const snapshot = structuredClone(input);
      const first = audit(input);
      expect(audit(input)).toEqual(first);
      expect(input).toEqual(snapshot);
    });
  });
});

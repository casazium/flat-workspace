import { describe, expect, it } from "vitest";
import { audit, classify, hasException, isBlocked } from "./index.ts";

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
});

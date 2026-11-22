import { describe, expect, it } from "vitest";
import { audit, classify } from "./index.ts";

describe("classify", () => {
  it.each([
    ["MIT", "allow"],
    ["Apache-2.0", "allow"],
    ["Apache 2.0", "allow"],
    ["(MIT OR GPL-3.0-only)", "allow"],
    ["MIT AND BSD-3-Clause", "allow"],
    ["MIT AND GPL-2.0-only", "deny"],
    ["MPL-2.0", "review"],
    ["LGPL-3.0-or-later", "review"],
    ["AGPL-3.0-only", "deny"],
    ["BUSL-1.1", "deny"],
    ["SSPL-1.0", "deny"],
    ["UNKNOWN", "deny"],
    ["", "deny"],
    ["Apache-2.0 WITH LLVM-exception", "review"],
  ])("%s → %s", (expr, verdict) => {
    expect(classify(expr)).toBe(verdict);
  });
});

describe("audit", () => {
  const report = {
    MIT: [{ name: "a", versions: ["1.0.0"], license: "MIT" }],
    "AGPL-3.0": [{ name: "b", versions: ["2.0.0"], license: "AGPL-3.0" }],
    "MPL-2.0": [{ name: "c", versions: ["3.0.0"], license: "MPL-2.0" }],
  };

  it("reports denied and review packages", () => {
    expect(audit(report).map((v) => [v.name, v.verdict])).toEqual([
      ["b", "deny"],
      ["c", "review"],
    ]);
  });

  it("skips packages with a recorded exception", () => {
    expect(audit(report, { c: "docs/decisions/0002" }).map((v) => v.name)).toEqual(["b"]);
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
});

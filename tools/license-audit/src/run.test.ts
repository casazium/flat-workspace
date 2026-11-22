import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { loadExceptions, loadReport, runAudit } from "./run.ts";

const dir = mkdtempSync(join(tmpdir(), "license-audit-"));
const file = (name: string, content: string) => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};
const report = JSON.stringify({ MIT: [{ name: "a", versions: ["1.0.0"], license: "MIT" }] });

describe("loadReport", () => {
  describe("positive", () => {
    it("reads a saved report file", () => {
      expect(loadReport(file("ok.json", report))).toHaveProperty("MIT");
    });

    it("runs pnpm through npm_execpath when launched by pnpm", () => {
      const exec = vi.fn(() => report);
      loadReport(undefined, { npm_execpath: "/x/pnpm/bin/pnpm.cjs" }, exec);
      expect(exec).toHaveBeenCalledWith(process.execPath, ["/x/pnpm/bin/pnpm.cjs", "licenses", "list", "--json"]);
    });

    it("runs the real pnpm and gets this workspace's report", { timeout: 60_000 }, () => {
      const real = loadReport(undefined);
      const names = Object.values(real).flat().map((p) => p.name);
      expect(names).toContain("vitest");
    });

    it("falls back to pnpm on PATH otherwise", () => {
      const exec = vi.fn(() => report);
      loadReport(undefined, { npm_execpath: "/x/npm-cli.js" }, exec);
      expect(exec).toHaveBeenCalledWith("pnpm", ["licenses", "list", "--json"]);
      loadReport(undefined, {}, exec);
      expect(exec).toHaveBeenLastCalledWith("pnpm", ["licenses", "list", "--json"]);
    });
  });

  describe("negative", () => {
    it("throws on a missing file", () => {
      expect(() => loadReport(join(dir, "missing.json"))).toThrow(/ENOENT/);
    });

    it("throws on invalid JSON", () => {
      expect(() => loadReport(file("bad.json", "{not json"))).toThrow(SyntaxError);
    });

    it.each([["[]"], ["null"], ['"MIT"'], ["42"]])("rejects the non-object report %s", (json) => {
      expect(() => loadReport(file("shape.json", json))).toThrow(/JSON object/);
    });

    it("propagates a pnpm failure", () => {
      const exec = vi.fn(() => {
        throw new Error("pnpm exited with 1");
      });
      expect(() => loadReport(undefined, {}, exec)).toThrow("pnpm exited with 1");
    });
  });

  describe("edge cases", () => {
    it("accepts an empty object and surrounding whitespace", () => {
      expect(loadReport(file("empty-obj.json", "  \n{}\n  "))).toEqual({});
    });

    it("throws a SyntaxError for an empty file", () => {
      expect(() => loadReport(file("empty.json", ""))).toThrow(SyntaxError);
    });

    // KNOWN LIMITATION: a UTF-8 BOM is kept by readFileSync and rejected by JSON.parse.
    // Acceptable: pnpm never writes a BOM, and the failure is loud (the audit stops), not silent.
    it("rejects a report file that starts with a UTF-8 BOM", () => {
      expect(() => loadReport(file("bom.json", "\uFEFF{}"))).toThrow(SyntaxError);
    });

    // KNOWN LIMITATION: only the top level is checked; a non-array group crashes runAudit with a TypeError.
    // Acceptable: the report comes from pnpm, and a crash still fails the audit (fail-closed).
    it("accepts a report whose groups are not arrays, which runAudit then can't iterate", () => {
      const odd = loadReport(file("odd.json", '{"MIT": 1}'));
      expect(odd).toEqual({ MIT: 1 });
      expect(() => runAudit(odd, {})).toThrow(TypeError);
    });

    // KNOWN LIMITATION: an empty-string path is falsy, so pnpm runs instead of reading "".
    // Acceptable: the result is still a real, fully audited report, never a skipped audit.
    it("runs pnpm when the file argument is an empty string", () => {
      const exec = vi.fn(() => report);
      expect(loadReport("", {}, exec)).toEqual(JSON.parse(report));
      expect(exec).toHaveBeenCalledWith("pnpm", ["licenses", "list", "--json"]);
    });

    // KNOWN LIMITATION: npm_execpath is matched by substring, so an npm path containing "pnpm" is run as pnpm.
    // Acceptable: a wrong binary fails loudly (bad JSON or non-zero exit), which fails the audit.
    it("treats any npm_execpath containing pnpm as pnpm, and an uppercase PNPM as not", () => {
      const exec = vi.fn(() => report);
      loadReport(undefined, { npm_execpath: "/home/pnpm-fan/npm/bin/npm-cli.js" }, exec);
      expect(exec).toHaveBeenLastCalledWith(process.execPath, ["/home/pnpm-fan/npm/bin/npm-cli.js", "licenses", "list", "--json"]);
      loadReport(undefined, { npm_execpath: "/x/PNPM/PNPM.cjs" }, exec);
      expect(exec).toHaveBeenLastCalledWith("pnpm", ["licenses", "list", "--json"]);
    });

    it("falls back to pnpm on PATH when npm_execpath is an empty string", () => {
      const exec = vi.fn(() => report);
      loadReport(undefined, { npm_execpath: "" }, exec);
      expect(exec).toHaveBeenCalledWith("pnpm", ["licenses", "list", "--json"]);
    });

    it("prefers the file over pnpm when both are available, without calling exec", () => {
      const exec = vi.fn(() => "{}");
      expect(loadReport(file("pref.json", report), { npm_execpath: "/x/pnpm.cjs" }, exec)).toEqual(JSON.parse(report));
      expect(exec).not.toHaveBeenCalled();
    });

    it("throws a SyntaxError when pnpm prints nothing", () => {
      expect(() => loadReport(undefined, {}, () => "")).toThrow(SyntaxError);
    });

    it("keeps Unicode package names and the last of duplicate keys", () => {
      const parsed = loadReport(file("dup.json", '{"MIT": [{"name": "a"}], "MIT": [{"name": "ünïcødé", "versions": []}]}'));
      expect(parsed).toEqual({ MIT: [{ name: "ünïcødé", versions: [] }] });
    });
  });
});

describe("loadExceptions", () => {
  describe("positive", () => {
    it("reads the committed exceptions file, and every entry points at a decision record that exists", () => {
      const committed = loadExceptions(new URL("../exceptions.json", import.meta.url));
      for (const [pkg, record] of Object.entries(committed)) {
        expect(record, pkg).toMatch(/^docs\/decisions\/\d{4}-.+\.md$/);
        expect(existsSync(new URL(`../../../${record}`, import.meta.url)), `${pkg} → ${record}`).toBe(true);
      }
    });

    it("reads package-to-decision mappings", () => {
      expect(loadExceptions(file("ex.json", '{"x":"docs/decisions/0009"}'))).toEqual({ x: "docs/decisions/0009" });
    });
  });

  describe("negative", () => {
    it.each([["[]"], ["null"], ["1"]])("rejects the non-object %s", (json) => {
      expect(() => loadExceptions(file("ex-bad.json", json))).toThrow(/must be an object/);
    });
  });

  describe("edge cases", () => {
    it("reads an empty object as no exceptions, from a path string or a file URL", () => {
      const path = file("ex-empty.json", "{}");
      expect(loadExceptions(path)).toEqual({});
      expect(loadExceptions(pathToFileURL(path))).toEqual({});
    });

    it("throws on an empty or missing file", () => {
      expect(() => loadExceptions(file("ex-blank.json", ""))).toThrow(SyntaxError);
      expect(() => loadExceptions(join(dir, "ex-missing.json"))).toThrow(/ENOENT/);
    });

    // KNOWN LIMITATION: values are not type-checked here; only the keys are used by hasException.
    // Acceptable: the committed file's values are checked against existing decision records in a positive test.
    it("accepts non-string values", () => {
      expect(loadExceptions(file("ex-num.json", '{"x": 1, "y": null}'))).toEqual({ x: 1, y: null });
    });

    it("keeps wildcard and scoped keys verbatim", () => {
      expect(loadExceptions(file("ex-keys.json", '{"@s/*": "r", "*": "r", " a ": "r"}'))).toEqual({ "@s/*": "r", "*": "r", " a ": "r" });
    });
  });
});

describe("runAudit", () => {
  describe("positive", () => {
    it("passes and counts packages when everything is allowed", () => {
      expect(runAudit(JSON.parse(report), {})).toEqual({
        code: 0,
        out: ["license-audit: 1 packages, all allowed."],
        err: [],
      });
    });
  });

  describe("negative", () => {
    it("fails and lists each violation", () => {
      const result = runAudit({ "GPL-3.0": [{ name: "g", versions: ["1.0.0", "1.1.0"], license: "GPL-3.0" }] }, {});
      expect(result.code).toBe(1);
      expect(result.err[0]).toBe("license-audit: 1 of 1 packages need attention:");
      expect(result.err[1]).toContain("DENY");
      expect(result.err[1]).toContain("g@1.0.0,1.1.0");
      expect(result.err.join("\n")).not.toContain("paid registries");
    });

    it("explains that blocked packages can't be excepted", () => {
      const result = runAudit({ MIT: [{ name: "@tiptap-pro/x", versions: ["1.0.0"], license: "MIT" }] }, {});
      expect(result.code).toBe(1);
      expect(result.err).toContain("BLOCKED packages come from paid registries and must be removed; exceptions don't apply.");
    });
  });

  describe("edge cases", () => {
    it("passes an empty report and a report of empty groups with a count of 0", () => {
      expect(runAudit({}, {}).out).toEqual(["license-audit: 0 packages, all allowed."]);
      expect(runAudit({ MIT: [], "GPL-3.0-only": [] }, {})).toEqual({ code: 0, out: ["license-audit: 0 packages, all allowed."], err: [] });
    });

    it("counts excepted and allowed packages in the total, and passes when the only review package is excepted", () => {
      const r = { MIT: [{ name: "a", versions: ["1"] }], "MPL-2.0": [{ name: "m", versions: ["1"] }] };
      expect(runAudit(r, { m: "docs/decisions/0004-x.md" }).out).toEqual(["license-audit: 2 packages, all allowed."]);
      expect(runAudit(r, {}).err[0]).toBe("license-audit: 1 of 2 packages need attention:");
    });

    it("pads verdicts to seven columns and prints the full output for mixed violations in name order", () => {
      const r = {
        "GPL-3.0-only": [{ name: "z", versions: ["1.0.0"] }],
        "MPL-2.0": [{ name: "m", versions: [] }],
        MIT: [{ name: "@tiptap-pro/a", versions: ["2.0.0", "2.1.0"] }],
      };
      expect(runAudit(r, {})).toEqual({
        code: 1,
        out: [],
        err: [
          "license-audit: 3 of 3 packages need attention:",
          "  BLOCKED @tiptap-pro/a@2.0.0,2.1.0  (MIT)",
          "  REVIEW  m@  (MPL-2.0)",
          "  DENY    z@1.0.0  (GPL-3.0-only)",
          "BLOCKED packages come from paid registries and must be removed; exceptions don't apply.",
          "Allowed licenses and the review process are in CLAUDE.md. Record a decision before adding an exception.",
        ],
      });
    });

    it("prints an empty license in the parentheses", () => {
      expect(runAudit({ MIT: [{ name: "e", versions: ["1"], license: "" }] }, {}).err[1]).toBe("  DENY    e@1  ()");
    });

    it("lists 1,000 violations, one line each plus the header and footer", () => {
      const pkgs = Array.from({ length: 1000 }, (_, i) => ({ name: `p${String(i).padStart(4, "0")}`, versions: ["1"] }));
      const result = runAudit({ "GPL-3.0-only": pkgs }, {});
      expect(result.err).toHaveLength(1002);
      expect(result.err[0]).toBe("license-audit: 1000 of 1000 packages need attention:");
      expect(result.err[1000]).toBe("  DENY    p0999@1  (GPL-3.0-only)");
    });
  });
});

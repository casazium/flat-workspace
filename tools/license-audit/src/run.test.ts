import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});

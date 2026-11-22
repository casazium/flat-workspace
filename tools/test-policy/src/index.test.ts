import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  checkPackage,
  checkRepo,
  checkTestFile,
  checkThresholds,
  countTestFiles,
  listRepoFiles,
  packageDirs,
  readerFor,
  report,
} from "./index.ts";

const both = 'describe("x", () => { describe("positive", () => {}); describe("negative", () => {}); });';
const shared = "thresholds: { lines: 90, statements: 90, functions: 90, branches: 85 }";
const goodPkg = {
  dir: "packages/a",
  files: ["packages/a/src/a.ts", "packages/a/src/a.test.ts", "packages/a/package.json"],
  packageJson: JSON.stringify({ scripts: { test: "vitest run --coverage" } }),
  vitestConfig: 'export { default } from "../../vitest.shared.ts";\n',
};

describe("checkTestFile", () => {
  describe("positive", () => {
    it("accepts a file with both suites", () => {
      expect(checkTestFile("a.test.ts", both)).toEqual([]);
    });

    it("accepts single quotes, backticks and whitespace before the name", () => {
      expect(checkTestFile("a.test.ts", "describe('positive', f); describe(`negative`, f)")).toEqual([]);
      expect(checkTestFile("a.test.ts", 'describe(\n  "positive", f); describe( "negative", f)')).toEqual([]);
    });
  });

  describe("negative", () => {
    it("reports a missing negative suite", () => {
      expect(checkTestFile("a.test.ts", 'describe("positive", f)')).toEqual(['a.test.ts: missing describe("negative", …)']);
    });

    it("reports a missing positive suite", () => {
      expect(checkTestFile("a.test.ts", 'describe("negative", f)')).toEqual(['a.test.ts: missing describe("positive", …)']);
    });

    it("reports both for an empty file", () => {
      expect(checkTestFile("a.test.ts", "")).toHaveLength(2);
    });

    it("doesn't count the words outside a describe call, or mismatched quotes", () => {
      expect(checkTestFile("a.test.ts", 'it("positive", f); // negative')).toHaveLength(2);
      expect(checkTestFile("a.test.ts", "describe(\"positive', f); describe('negative\", f)")).toHaveLength(2);
      expect(checkTestFile("a.test.ts", 'subdescribe("positive", f); describe("negatives", f)')).toHaveLength(2);
    });
  });
});

describe("checkPackage", () => {
  describe("positive", () => {
    it("accepts a package with tests, coverage and the shared config", () => {
      expect(checkPackage(goodPkg)).toEqual([]);
    });

    it("ignores a package with no source yet", () => {
      expect(checkPackage({ ...goodPkg, files: ["packages/a/package.json"], packageJson: "{}", vitestConfig: undefined })).toEqual([]);
    });

    it("accepts .tsx sources and tests", () => {
      expect(checkPackage({ ...goodPkg, files: ["packages/a/src/A.tsx", "packages/a/src/A.test.tsx"] })).toEqual([]);
    });
  });

  describe("negative", () => {
    it("requires tests when there is source", () => {
      expect(checkPackage({ ...goodPkg, files: ["packages/a/src/a.ts"] })).toEqual(["packages/a: has source files but no tests"]);
    });

    it("doesn't count source outside src/", () => {
      expect(checkPackage({ ...goodPkg, files: ["packages/a/scripts/x.ts", "packages/a/src/a.ts"] })).toContain(
        "packages/a: has source files but no tests",
      );
    });

    it.each([
      [{}],
      [{ scripts: {} }],
      [{ scripts: { test: "vitest run" } }],
      [{ scripts: { test: "vitest --coverage" } }],
      [{ scripts: { test: 42 } }],
    ])("requires a vitest run --coverage test script: %j", (manifest) => {
      expect(checkPackage({ ...goodPkg, packageJson: JSON.stringify(manifest) })).toEqual([
        'packages/a/package.json: "test" script must run "vitest run --coverage"',
      ]);
    });

    it("reports an unreadable package.json", () => {
      expect(checkPackage({ ...goodPkg, packageJson: "{oops" })).toEqual(["packages/a/package.json: not valid JSON"]);
    });

    it("requires a vitest config", () => {
      expect(checkPackage({ ...goodPkg, vitestConfig: undefined })).toEqual(["packages/a: missing vitest.config.ts"]);
    });

    it("requires the config to re-export the shared one", () => {
      expect(checkPackage({ ...goodPkg, vitestConfig: "export default { test: { coverage: {} } }" })).toEqual([
        "packages/a/vitest.config.ts: must re-export the shared config from vitest.shared.ts",
      ]);
    });
  });
});

describe("checkThresholds", () => {
  describe("positive", () => {
    it("accepts the floor", () => {
      expect(checkThresholds(shared)).toEqual([]);
    });

    it("accepts thresholds above the floor", () => {
      expect(checkThresholds("lines: 95, statements: 95.5, functions: 100, branches: 90")).toEqual([]);
    });
  });

  describe("negative", () => {
    it("reports a missing shared config", () => {
      expect(checkThresholds(undefined)).toEqual(["vitest.shared.ts: missing"]);
    });

    it("reports a lowered threshold", () => {
      expect(checkThresholds(shared.replace("branches: 85", "branches: 70"))).toEqual([
        "vitest.shared.ts: branches threshold 70 is below the floor of 85",
      ]);
    });

    it("reports a removed threshold", () => {
      expect(checkThresholds("lines: 90, statements: 90, functions: 90")).toEqual(["vitest.shared.ts: no branches threshold"]);
    });
  });
});

describe("packageDirs", () => {
  describe("positive", () => {
    it("finds workspace packages by their package.json, sorted", () => {
      expect(packageDirs(["tools/b/package.json", "apps/web/package.json", "packages/a/package.json"])).toEqual([
        "apps/web",
        "packages/a",
        "tools/b",
      ]);
    });
  });

  describe("negative", () => {
    it("ignores the root, nested and non-workspace manifests", () => {
      expect(packageDirs(["package.json", "packages/a/fixtures/x/package.json", "docs/package.json"])).toEqual([]);
    });
  });
});

describe("checkRepo", () => {
  const repo: Record<string, string> = {
    "vitest.shared.ts": shared,
    "packages/a/package.json": goodPkg.packageJson,
    "packages/a/vitest.config.ts": goodPkg.vitestConfig,
    "packages/a/src/a.ts": "export const a = 1;",
    "packages/a/src/a.test.ts": both,
    "docs/notes.test.ts": "not checked",
    "docs/notes.spec.ts": "not checked",
  };
  const read = (p: string) => repo[p];
  const files = Object.keys(repo);
  const spike = {
    "spikes/s/package.json": goodPkg.packageJson,
    "spikes/s/vitest.config.ts": goodPkg.vitestConfig,
    "spikes/s/src/s.ts": "export const s = 1;",
    "spikes/s/src/s.test.ts": both,
    "spikes/s/e2e/app.spec.ts": 'test.describe("positive", f); test.describe("negative", f);',
  };

  describe("positive", () => {
    it("passes a compliant repository", () => {
      expect(checkRepo(files, read)).toEqual([]);
    });

    it("checks spikes and Playwright spec files too, accepting test.describe suites", () => {
      const withSpike: Record<string, string> = { ...repo, ...spike };
      expect(checkRepo(Object.keys(withSpike), (p) => withSpike[p])).toEqual([]);
      expect(packageDirs(Object.keys(withSpike))).toContain("spikes/s");
    });
  });

  describe("negative", () => {
    it("flags a spike spec file without a negative suite", () => {
      const withSpike: Record<string, string> = { ...repo, ...spike, "spikes/s/e2e/app.spec.ts": 'test.describe("positive", f)' };
      expect(checkRepo(Object.keys(withSpike), (p) => withSpike[p])).toEqual(['spikes/s/e2e/app.spec.ts: missing describe("negative", …)']);
    });

    it("flags a spike with source but no unit tests", () => {
      const withSpike: Record<string, string> = { ...repo, ...spike };
      delete withSpike["spikes/s/src/s.test.ts"];
      expect(checkRepo(Object.keys(withSpike), (p) => withSpike[p])).toEqual(["spikes/s: has source files but no tests"]);
    });

    it("collects problems from thresholds, test files and packages", () => {
      const broken = { ...repo, "vitest.shared.ts": "", "packages/a/src/a.test.ts": "" };
      const problems = checkRepo(Object.keys(broken), (p) => broken[p as keyof typeof broken]);
      expect(problems).toContain("vitest.shared.ts: no lines threshold");
      expect(problems).toContain('packages/a/src/a.test.ts: missing describe("positive", …)');
    });

    it("treats an unreadable test file as empty", () => {
      expect(checkRepo([...files, "packages/a/src/gone.test.ts"], read)).toHaveLength(2);
    });

    it("treats an unreadable package.json as invalid", () => {
      const without = files.filter((f) => f !== "packages/a/package.json");
      expect(checkRepo([...without, "packages/a/package.json"], (p) => (p.endsWith("package.json") ? undefined : read(p)))).toEqual([
        "packages/a/package.json: not valid JSON",
      ]);
    });
  });
});

describe("listRepoFiles", () => {
  describe("positive", () => {
    it("lists this repository's files", () => {
      const { files } = listRepoFiles();
      expect(files).toContain("tools/test-policy/src/index.ts");
    });

    it("splits NUL-separated output from the root", () => {
      const exec = vi.fn((_c: string, args: string[]) => (args[0] === "rev-parse" ? "/r\n" : "a\0b\0"));
      expect(listRepoFiles("/r/x", exec)).toEqual({ root: "/r", files: ["a", "b"] });
    });
  });

  describe("negative", () => {
    it("throws outside a git repository", () => {
      expect(() => listRepoFiles(mkdtempSync(join(tmpdir(), "not-a-repo-")))).toThrow();
    });
  });
});

describe("readerFor", () => {
  const root = new URL("../", import.meta.url).pathname.replace(/\/$/, "");

  describe("positive", () => {
    it("reads a file relative to the root", () => {
      expect(readerFor(root)("package.json")).toContain("@tools/test-policy");
    });
  });

  describe("negative", () => {
    it("returns undefined for a missing file", () => {
      expect(readerFor(root)("nope.txt")).toBeUndefined();
    });
  });
});

describe("countTestFiles and report", () => {
  describe("positive", () => {
    it("counts .test and .spec files, ts and tsx", () => {
      expect(countTestFiles(["a.test.ts", "b.test.tsx", "e.spec.ts", "c.ts", "test.ts", "spec.ts"])).toBe(3);
    });

    it("passes with a summary when there are no problems", () => {
      expect(report(4, [])).toEqual({
        code: 0,
        out: ["test-policy: 4 test files, all with positive and negative suites."],
        err: [],
      });
    });
  });

  describe("negative", () => {
    it("fails and lists every problem", () => {
      expect(report(1, ["p1", "p2"])).toEqual({
        code: 1,
        out: [],
        err: ["test-policy: 2 problem(s):", "  p1", "  p2", "The testing rules are in CLAUDE.md."],
      });
    });
  });
});

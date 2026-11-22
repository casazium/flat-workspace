import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Testing policy (CLAUDE.md):
 * - every test file has `describe("positive", …)`, `describe("negative", …)` and `describe("edge cases", …)` suites;
 * - every workspace package with source has tests, runs them with coverage, and uses the shared config;
 * - the shared coverage thresholds never drop below the floor.
 */
export const FLOOR = { lines: 90, statements: 90, functions: 90, branches: 85 } as const;

/** Suites every test file must contain (CLAUDE.md). */
export const REQUIRED_SUITES = ["positive", "negative", "edge cases"] as const;

const suite = (name: string) => new RegExp(`\\bdescribe\\(\\s*(["'\`])${name}\\1`);

export function checkTestFile(file: string, content: string): string[] {
  return REQUIRED_SUITES.filter((name) => !suite(name).test(content)).map((name) => `${file}: missing describe("${name}", …)`);
}

export type PackageInfo = {
  dir: string;
  /** Repo-relative paths of every file under the package. */
  files: string[];
  packageJson: string;
  vitestConfig: string | undefined;
};

const SHARED_REEXPORT = /export\s*\{\s*default\s*\}\s*from\s*["'](\.\.\/)+vitest\.shared\.ts["']/;

export function checkPackage(pkg: PackageInfo): string[] {
  const problems: string[] = [];
  const inSrc = pkg.files.filter((f) => f.startsWith(`${pkg.dir}/src/`) && /\.tsx?$/.test(f));
  const tests = inSrc.filter((f) => /\.test\.tsx?$/.test(f));
  const sources = inSrc.filter((f) => !/\.test\.tsx?$/.test(f));
  if (sources.length === 0) return problems;

  if (tests.length === 0) problems.push(`${pkg.dir}: has source files but no tests`);

  let script: unknown;
  try {
    script = (JSON.parse(pkg.packageJson) as { scripts?: Record<string, unknown> }).scripts?.["test"];
  } catch {
    problems.push(`${pkg.dir}/package.json: not valid JSON`);
    return problems;
  }
  if (typeof script !== "string" || !/\bvitest run\b/.test(script) || !/--coverage\b/.test(script)) {
    problems.push(`${pkg.dir}/package.json: "test" script must run "vitest run --coverage"`);
  }
  if (pkg.vitestConfig === undefined) {
    problems.push(`${pkg.dir}: missing vitest.config.ts`);
  } else if (!SHARED_REEXPORT.test(pkg.vitestConfig)) {
    problems.push(`${pkg.dir}/vitest.config.ts: must re-export the shared config from vitest.shared.ts`);
  }
  return problems;
}

export function checkThresholds(shared: string | undefined): string[] {
  if (shared === undefined) return ["vitest.shared.ts: missing"];
  const problems: string[] = [];
  for (const [key, floor] of Object.entries(FLOOR)) {
    const match = new RegExp(`\\b${key}\\s*:\\s*(\\d+(?:\\.\\d+)?)`).exec(shared);
    if (!match) problems.push(`vitest.shared.ts: no ${key} threshold`);
    else if (Number(match[1]) < floor) problems.push(`vitest.shared.ts: ${key} threshold ${match[1]} is below the floor of ${floor}`);
  }
  return problems;
}

/** Workspace package directories (apps/x, packages/x, tools/x) found by their package.json. */
export function packageDirs(files: string[]): string[] {
  return files
    .map((f) => /^((?:apps|packages|tools|spikes)\/[^/]+)\/package\.json$/.exec(f)?.[1])
    .filter((d): d is string => d !== undefined)
    .sort();
}

export type Read = (repoPath: string) => string | undefined;

export function checkRepo(files: string[], read: Read): string[] {
  const problems = checkThresholds(read("vitest.shared.ts"));
  for (const file of files) {
    if (/^(apps|packages|tools|spikes)\/.+\.(test|spec)\.tsx?$/.test(file)) problems.push(...checkTestFile(file, read(file) ?? ""));
  }
  for (const dir of packageDirs(files)) {
    problems.push(
      ...checkPackage({
        dir,
        files: files.filter((f) => f.startsWith(`${dir}/`)),
        packageJson: read(`${dir}/package.json`) ?? "",
        vitestConfig: read(`${dir}/vitest.config.ts`),
      }),
    );
  }
  return problems;
}

export type Exec = (cmd: string, args: string[], cwd?: string) => string;

const defaultExec: Exec = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/** The repository root and every tracked or untracked (not ignored) file, relative to it. */
export function listRepoFiles(cwd: string = process.cwd(), exec: Exec = defaultExec): { root: string; files: string[] } {
  const root = exec("git", ["rev-parse", "--show-toplevel"], cwd).trim();
  const files = exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root)
    .split("\0")
    .filter(Boolean);
  return { root, files };
}

/** Reads repo-relative paths as UTF-8; a missing file reads as undefined. */
export const readerFor =
  (root: string): Read =>
  (repoPath) => {
    try {
      return readFileSync(`${root}/${repoPath}`, "utf8");
    } catch {
      return undefined;
    }
  };

export const countTestFiles = (files: string[]): number => files.filter((f) => /\.(test|spec)\.tsx?$/.test(f)).length;

export type RunResult = { code: 0 | 1; out: string[]; err: string[] };

export function report(testFiles: number, problems: string[]): RunResult {
  if (problems.length === 0) {
    return { code: 0, out: [`test-policy: ${testFiles} test files, all with positive, negative and edge-case suites.`], err: [] };
  }
  return {
    code: 1,
    out: [],
    err: [`test-policy: ${problems.length} problem(s):`, ...problems.map((p) => `  ${p}`), "The testing rules are in CLAUDE.md."],
  };
}

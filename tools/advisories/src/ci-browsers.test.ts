import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The end-to-end tests run in several jobs for each Playwright project, each with a share of the files, and main's branch
 * protection requires two small jobs, `e2e` and `e2e-phone`, that pass only if all of those did (decisions 0127 and
 * 0147). A project or a share left out of the matrix, or a gate that skips when it should fail, would let an untested
 * change merge with every check green.
 */
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const workflow = read(".github/workflows/ci.yml");
const GATES = ["e2e", "e2e-phone"];

/** A job's own lines, from its name to the next job's, without comments. */
function job(name: string): string {
  const lines = workflow.slice(workflow.indexOf("\njobs:\n") + 7).split("\n");
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) throw new Error(`no job named ${name}`);
  const length = lines.slice(start + 1).findIndex((l) => /^ {2}[\w-]+:$/.test(l));
  return lines.slice(start, length < 0 ? undefined : start + 1 + length).filter((l) => !/^\s*#/.test(l)).join("\n");
}

/** Runs a gate's own script as GitHub does (`bash -e`), with the browser jobs' result it would be given. */
function gate(name: string, result: string): number | null {
  const script = job(name).split("        run: |\n")[1];
  if (!script) throw new Error(`${name} has no script`);
  return spawnSync("bash", ["-e", "-c", script.replace(/^ {10}/gm, "")], { env: { PATH: process.env.PATH, RESULT: result } }).status;
}

const browsers = job("e2e-browsers");
type Entry = { project: string; shard: number; of: number; extras: boolean };
/** The matrix's jobs, one a line. */
const entriesOf = (yaml: string): Entry[] =>
  [...yaml.matchAll(/^ {10}- \{ project: ([\w-]+), shard: (\d+), of: (\d+)(, extras: true)? \}$/gm)].map((m) => ({ project: m[1]!, shard: Number(m[2]), of: Number(m[3]), extras: m[4] !== undefined }));
const matrix = entriesOf(browsers);
/** What is wrong with the shares: a project whose jobs aren't exactly 1 to `of`, all with the same `of`. */
const wrongShares = (entries: readonly Entry[]) =>
  [...new Set(entries.map((e) => e.project))].filter((project) => {
    const its = entries.filter((e) => e.project === project);
    return its.some((e) => e.of !== its.length) || its.map((e) => e.shard).sort((a, b) => a - b).some((shard, i) => shard !== i + 1);
  });

describe("positive", () => {
  it("runs every Playwright project the web app has, and every share of its files once", () => {
    const projects = [...read("apps/web/playwright.config.ts").split("  projects: [")[1]!.matchAll(/\bname:\s*["'`]([^"'`]+)["'`]/g)].map((m) => m[1]!);
    expect(projects.length).toBeGreaterThanOrEqual(4);
    expect([...new Set(matrix.map((e) => e.project))].sort()).toEqual([...projects].sort());
    expect(wrongShares(matrix)).toEqual([]);
    // Every job in the matrix is one of the lines read here, and nothing else adds to it or takes from it.
    expect(browsers.slice(browsers.indexOf("      matrix:\n"), browsers.indexOf("    steps:")).trimEnd().split("\n")).toHaveLength(2 + matrix.length);
    expect(browsers).not.toMatch(/^\s*exclude:/m);
    // A step of its own line: one with an `if` could leave a browser's job green with nothing run.
    expect(browsers).toMatch(/^ {6}- run: pnpm --filter @workspace\/web exec playwright test --project \$\{\{ matrix\.project \}\} --shard \$\{\{ matrix\.shard \}\}\/\$\{\{ matrix\.of \}\}$/m);
  });

  it.each(GATES)("%s passes when every browser's job passed", (name) => {
    expect(gate(name, "success")).toBe(0);
    expect(job(name)).toMatch(/^ {4}needs: \[changes, e2e-browsers\]$/m);
    expect(job(name)).toMatch(/^ {10}RESULT: \$\{\{ needs\.e2e-browsers\.result \}\}$/m);
  });

  it("runs the benchmarks, the parity test and the import check in one of the jobs", () => {
    expect(matrix.filter((e) => e.extras)).toHaveLength(1);
    expect(browsers).toMatch(/- if: steps\.scope\.outputs\.bench == 'true'\n\s+run: pnpm --filter @spikes\/editor-bench e2e$/m);
    expect(browsers).toMatch(/- if: steps\.scope\.outputs\.parity == 'true'\n\s+run: pnpm --filter @workspace\/web parity$/m);
    expect(browsers).toMatch(/- if: matrix\.extras\n\s+run: pnpm --filter @workspace\/web e2e:check$/m);
  });
});

describe("negative", () => {
  it.each(GATES.flatMap((name) => ["failure", "cancelled", "skipped"].map((result) => [name, result] as const)))("%s fails when the browsers' jobs ended in %s", (name, result) => {
    expect(gate(name, result)).toBe(1);
  });

  it.each(GATES)("%s has one step, and no condition that could skip it", (name) => {
    expect(job(name).match(/^ {6}- /gm)).toHaveLength(1);
    expect(job(name)).not.toMatch(/^ {6,}(?:- )?if:/m);
  });

  it("finds a share left out, run twice, or numbered past the last", () => {
    const without = (i: number) => matrix.filter((_, at) => at !== i);
    for (const [i, e] of matrix.entries()) {
      expect(wrongShares(without(i))).toEqual([e.project]);
      expect(wrongShares([...without(i), { ...e, shard: e.shard === 1 ? 2 : 1 }])).toEqual([e.project]);
      expect(wrongShares([...without(i), { ...e, of: e.of + 1 }])).toEqual([e.project]);
      expect(wrongShares([...without(i), { ...e, shard: e.of + 1 }])).toEqual([e.project]);
    }
  });

  it("lets no step of a browser's job fail quietly", () => {
    for (const name of ["e2e-browsers", ...GATES]) expect(job(name)).not.toContain("continue-on-error");
  });
});

describe("edge cases", () => {
  it.each(GATES)("%s fails on no result at all, or one that only starts like a pass", (name) => {
    expect(gate(name, "")).toBe(1);
    expect(gate(name, "success failure")).toBe(1);
  });

  // GitHub counts a skipped check as passed, so a cancelled run must reach the gate.
  it.each(GATES)("%s runs even when the run was cancelled, and skips only when only docs changed", (name) => {
    expect(job(name)).toMatch(/^ {4}if: \$\{\{ always\(\) && needs\.changes\.outputs\.code != 'false' \}\}$/m);
    expect(browsers).toMatch(/^ {4}if: \$\{\{ !cancelled\(\) && needs\.changes\.outputs\.code != 'false' \}\}$/m);
  });

  it("lets every job finish when one fails, and keeps each one's traces apart", () => {
    expect(browsers).toMatch(/^ {6}fail-fast: false$/m);
    expect(browsers).toMatch(/^ {10}name: e2e-traces-\$\{\{ matrix\.project \}\}-\$\{\{ matrix\.shard \}\}$/m);
    expect(browsers).toMatch(/^ {4}name: e2e \(\$\{\{ matrix\.project \}\} \$\{\{ matrix\.shard \}\}\/\$\{\{ matrix\.of \}\}\)$/m);
  });
});

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { audit, type PnpmLicenses } from "./index.ts";

// Usage: node tools/license-audit/src/cli.ts [licenses.json]
// Without a file, runs `pnpm licenses list --json` for every workspace package and dependency.
function loadReport(file: string | undefined): PnpmLicenses {
  if (file) return JSON.parse(readFileSync(file, "utf8")) as PnpmLicenses;
  // Under `pnpm run`, npm_execpath points at pnpm itself; otherwise fall back to pnpm on PATH.
  const pnpmJs = process.env["npm_execpath"];
  const [cmd, args] = pnpmJs?.includes("pnpm")
    ? [process.execPath, [pnpmJs, "licenses", "list", "--json"]]
    : ["pnpm", ["licenses", "list", "--json"]];
  const out = execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out) as PnpmLicenses;
}

const exceptionsUrl = new URL("../exceptions.json", import.meta.url);
const exceptions = JSON.parse(readFileSync(exceptionsUrl, "utf8")) as Record<string, string>;
const report = loadReport(process.argv[2]);
const violations = audit(report, exceptions);
const total = Object.values(report).reduce((n, pkgs) => n + pkgs.length, 0);

if (violations.length === 0) {
  console.log(`license-audit: ${total} packages, all allowed.`);
} else {
  console.error(`license-audit: ${violations.length} of ${total} packages need attention:`);
  for (const v of violations) {
    console.error(`  ${v.verdict.toUpperCase().padEnd(7)} ${v.name}@${v.versions.join(",")}  (${v.license})`);
  }
  if (violations.some((v) => v.verdict === "blocked")) {
    console.error("BLOCKED packages come from paid registries and must be removed; exceptions don't apply.");
  }
  console.error("Allowed licenses and the review process are in CLAUDE.md. Record a decision before adding an exception.");
  process.exitCode = 1;
}

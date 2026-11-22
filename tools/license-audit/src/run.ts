import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { audit, type PnpmLicenses } from "./index.ts";

export type Exec = (cmd: string, args: string[]) => string;

const defaultExec: Exec = (cmd, args) =>
  execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

/**
 * Read a saved `pnpm licenses list --json` report, or run pnpm to produce one.
 * Under `pnpm run`, npm_execpath points at pnpm itself; otherwise pnpm must be on PATH.
 */
export function loadReport(
  file: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  exec: Exec = defaultExec,
): PnpmLicenses {
  const text = file
    ? readFileSync(file, "utf8")
    : env["npm_execpath"]?.includes("pnpm")
      ? exec(process.execPath, [env["npm_execpath"], "licenses", "list", "--json"])
      : exec("pnpm", ["licenses", "list", "--json"]);
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("license report must be a JSON object keyed by license");
  }
  return parsed as PnpmLicenses;
}

export function loadExceptions(file: string | URL): Record<string, string> {
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("exceptions.json must be an object mapping package name to decision record");
  }
  return parsed as Record<string, string>;
}

export type RunResult = { code: 0 | 1; out: string[]; err: string[] };

export function runAudit(report: PnpmLicenses, exceptions: Record<string, string>): RunResult {
  const violations = audit(report, exceptions);
  const total = Object.values(report).reduce((n, pkgs) => n + pkgs.length, 0);
  if (violations.length === 0) {
    return { code: 0, out: [`license-audit: ${total} packages, all allowed.`], err: [] };
  }
  const err = [`license-audit: ${violations.length} of ${total} packages need attention:`];
  for (const v of violations) {
    err.push(`  ${v.verdict.toUpperCase().padEnd(7)} ${v.name}@${v.versions.join(",")}  (${v.license})`);
  }
  if (violations.some((v) => v.verdict === "blocked")) {
    err.push("BLOCKED packages come from paid registries and must be removed; exceptions don't apply.");
  }
  err.push("Allowed licenses and the review process are in CLAUDE.md. Record a decision before adding an exception.");
  return { code: 1, out: [], err };
}

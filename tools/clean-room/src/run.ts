import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { scanFile, type Finding } from "./index.ts";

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

/** Returns the file's bytes, or undefined if it no longer exists (deleted but still in the index). */
export type Read = (path: string) => Buffer | undefined;

export const readIfPresent: Read = (path) => {
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
};

export function scanRepo(root: string, files: string[], read: Read = readIfPresent): Finding[] {
  return files.flatMap((file) => {
    const buf = read(`${root}/${file}`);
    if (buf === undefined) return [];
    // Binary files: check the path only.
    return scanFile(file, buf.includes(0) ? "" : buf.toString("utf8"));
  });
}

export type RunResult = { code: 0 | 1; out: string[]; err: string[] };

export function report(fileCount: number, findings: Finding[]): RunResult {
  if (findings.length === 0) {
    return { code: 0, out: [`clean-room: ${fileCount} files, no Notion technology found.`], err: [] };
  }
  const err = [`clean-room: ${findings.length} finding(s):`];
  for (const f of findings) err.push(`  ${f.rule.padEnd(10)} ${f.file}:${f.line}  ${f.text.slice(0, 120)}`);
  err.push("The rule is in CLAUDE.md: no Notion technology, and no Notion names in apps/ or packages/.");
  return { code: 1, out: [], err };
}

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Import boundaries (CLAUDE.md: "The document format is ours, not the editor's").
 * Only the editor wrapper, the web app and spikes may depend on the editor library, so that replacing it
 * means rewriting one package, not migrating data or touching storage, sync, import or export.
 */
export type Rule = { name: string; packages: RegExp; allowedIn: RegExp; why: string };

export const RULES: Rule[] = [
  {
    name: "editor",
    packages: /^@tiptap\//,
    // Inside packages/editor, only the wrapper's own folder (and the manifest that declares it) may use the library,
    // so the package's main entry, which storage, sync and import load, never pulls it in.
    allowedIn: /^(packages\/editor\/(src\/tiptap\/|package\.json$)|apps\/web\/|spikes\/[^/]+\/)/,
    why: "only packages/editor/src/tiptap, apps/web and spikes/ may use the editor library",
  },
  {
    name: "editor-wrapper",
    packages: /^@workspace\/editor\/tiptap$/,
    allowedIn: /^(apps\/web|spikes\/[^/]+)\//,
    why: "only apps/web and spikes/ may load the editor wrapper; everything else works with our schema",
  },
];

export type Violation = { file: string; line: number; specifier: string; rule: string; why: string };

/** Code files we check for imports; package.json dependencies are checked separately. */
const CODE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * Module specifiers in a line: static and type imports, re-exports, side-effect imports,
 * dynamic import() and require(). A line can hold several.
 */
const SPECIFIER =
  /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*|\bexport\s*\*\s*from\s*)(["'`])([^"'`]+)\1/g;

export function specifiersIn(line: string): string[] {
  return [...line.matchAll(SPECIFIER)].map((m) => m[2] as string);
}

/** Dependency names declared in a package.json (all dependency fields). */
export function dependenciesIn(packageJson: string): string[] {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(packageJson) as Record<string, unknown>;
  } catch {
    return [];
  }
  const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
  return fields.flatMap((f) => {
    const deps = parsed[f];
    return deps && typeof deps === "object" && !Array.isArray(deps) ? Object.keys(deps) : [];
  });
}

/** This tool's own source and tests must spell out the imports they look for; its manifest is still checked. */
const SELF = /^tools\/boundaries\/src\//;

export function checkFile(file: string, content: string, rules: Rule[] = RULES): Violation[] {
  const isManifest = /(^|\/)package\.json$/.test(file);
  if (SELF.test(file) || (!isManifest && !CODE.test(file))) return [];
  const violations: Violation[] = [];
  for (const rule of rules) {
    if (rule.allowedIn.test(file)) continue;
    if (isManifest) {
      for (const dep of dependenciesIn(content)) {
        if (rule.packages.test(dep)) violations.push({ file, line: 0, specifier: dep, rule: rule.name, why: rule.why });
      }
      continue;
    }
    content.split("\n").forEach((text, i) => {
      for (const spec of specifiersIn(text)) {
        if (rule.packages.test(spec)) violations.push({ file, line: i + 1, specifier: spec, rule: rule.name, why: rule.why });
      }
    });
  }
  return violations;
}

export type Exec = (cmd: string, args: string[], cwd?: string) => string;
const defaultExec: Exec = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

export function listRepoFiles(cwd: string = process.cwd(), exec: Exec = defaultExec): { root: string; files: string[] } {
  const root = exec("git", ["rev-parse", "--show-toplevel"], cwd).trim();
  const files = exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root).split("\0").filter(Boolean);
  return { root, files };
}

export type Read = (repoPath: string) => string | undefined;
export const readerFor =
  (root: string): Read =>
  (p) => {
    try {
      return readFileSync(`${root}/${p}`, "utf8");
    } catch {
      return undefined;
    }
  };

export function checkRepo(files: string[], read: Read, rules: Rule[] = RULES): Violation[] {
  return files.flatMap((file) => {
    const content = read(file);
    return content === undefined ? [] : checkFile(file, content, rules);
  });
}

export type RunResult = { code: 0 | 1; out: string[]; err: string[] };

export function report(fileCount: number, violations: Violation[]): RunResult {
  if (violations.length === 0) return { code: 0, out: [`boundaries: ${fileCount} files, no import crosses a boundary.`], err: [] };
  return {
    code: 1,
    out: [],
    err: [
      `boundaries: ${violations.length} violation(s):`,
      ...violations.map((v) => `  ${v.file}:${v.line}  ${v.specifier}  (${v.why})`),
      // Only the editor's rules are CLAUDE.md's; the others say what to do beside each finding.
      ...(violations.some((v) => v.rule.startsWith("editor")) ? ["The rule is in CLAUDE.md: the document format is ours, not the editor's."] : []),
    ],
  };
}

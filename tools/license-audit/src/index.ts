/** License policy from CLAUDE.md. Anything not allowed or under review is denied. */
export const ALLOW = new Set([
  "MIT",
  "MIT-0",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "PostgreSQL",
  "Unlicense",
  "CC0-1.0",
  // OSI-approved permissive license; see docs/decisions/0002-test-coverage.md.
  "BlueOak-1.0.0",
]);

const REVIEW = [/^MPL-2\.0$/, /^LGPL-/];

/** Common non-SPDX spellings found in package.json files. */
const ALIASES: Record<string, string> = {
  "Apache 2.0": "Apache-2.0",
  "Apache-2": "Apache-2.0",
  "Apache License 2.0": "Apache-2.0",
  "BSD-3": "BSD-3-Clause",
  "BSD-2": "BSD-2-Clause",
  "CC0": "CC0-1.0",
  "The Unlicense": "Unlicense",
  "MIT*": "MIT",
};

/**
 * Packages from paid registries are blocked by name, whatever license they declare,
 * and an exception can't unblock them. TipTap Pro (comments, history, DOCX, AI) is commercial.
 */
export const BLOCKED_PACKAGES = [/^@tiptap-pro\//];

export const isBlocked = (name: string): boolean => BLOCKED_PACKAGES.some((re) => re.test(name));

export type Verdict = "allow" | "review" | "deny";

function classifyId(raw: string): Verdict {
  const id = ALIASES[raw.trim()] ?? raw.trim();
  if (ALLOW.has(id)) return "allow";
  if (REVIEW.some((re) => re.test(id))) return "review";
  return "deny";
}

const rank: Record<Verdict, number> = { allow: 0, review: 1, deny: 2 };
const best = (vs: Verdict[]): Verdict => vs.reduce((a, b) => (rank[a] <= rank[b] ? a : b));
const worst = (vs: Verdict[]): Verdict => vs.reduce((a, b) => (rank[a] >= rank[b] ? a : b));

/**
 * Classify an SPDX expression. "A OR B" passes if either side passes; "A AND B" only if both do.
 * Exceptions ("WITH ...") and anything unparseable go to review or deny, never allow.
 */
export function classify(expression: string): Verdict {
  const expr = expression.trim().replace(/^\((.*)\)$/, "$1").trim();
  if (expr === "") return "deny";
  if (/ WITH /i.test(expr)) return worst(["review", classify(expr.split(/ WITH /i)[0] ?? "")]);
  if (/ OR /i.test(expr)) return best(expr.split(/ OR /i).map(classify));
  if (/ AND /i.test(expr)) return worst(expr.split(/ AND /i).map(classify));
  return classifyId(expr);
}

/** Shape of `pnpm licenses list --json`: license name → packages under it. */
export type PnpmLicenses = Record<string, Array<{ name: string; versions: string[]; license?: string }>>;

export type Violation = {
  name: string;
  versions: string[];
  license: string;
  verdict: Exclude<Verdict, "allow"> | "blocked";
};

/**
 * True when exceptions.json records a decision for this package. A key ending in "*" matches by prefix,
 * for packages that ship one native binary per platform (lightningcss-darwin-arm64, lightningcss-linux-x64-gnu, …).
 */
export function hasException(name: string, exceptions: Record<string, string>): boolean {
  return Object.keys(exceptions).some((key) =>
    key.endsWith("*") ? key.length > 1 && name.startsWith(key.slice(0, -1)) : key === name,
  );
}

/**
 * Blocked packages, plus packages whose license is not allowed. An exception covers only licenses
 * under review (MPL, LGPL); denied licenses and blocked packages can't be excepted (CLAUDE.md).
 */
export function audit(report: PnpmLicenses, exceptions: Record<string, string> = {}): Violation[] {
  const violations: Violation[] = [];
  for (const [group, pkgs] of Object.entries(report)) {
    for (const pkg of pkgs) {
      const license = pkg.license ?? group;
      if (isBlocked(pkg.name)) {
        violations.push({ name: pkg.name, versions: pkg.versions, license, verdict: "blocked" });
        continue;
      }
      const verdict = classify(license);
      if (verdict === "allow" || (verdict === "review" && hasException(pkg.name, exceptions))) continue;
      violations.push({ name: pkg.name, versions: pkg.versions, license, verdict });
    }
  }
  return violations.sort((a, b) => a.name.localeCompare(b.name));
}

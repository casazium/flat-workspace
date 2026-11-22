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

// SPDX license ids are case-insensitive, so all lookups use lowercase.
const ALLOW_LOWER = new Set([...ALLOW].map((id) => id.toLowerCase()));
const ALIASES_LOWER = new Map(Object.entries(ALIASES).map(([k, v]) => [k.toLowerCase(), v.toLowerCase()]));
const REVIEW_LOWER = REVIEW.map((re) => new RegExp(re.source, "i"));

function classifyId(raw: string): Verdict {
  const lower = raw.toLowerCase();
  const id = ALIASES_LOWER.get(lower) ?? lower;
  if (ALLOW_LOWER.has(id)) return "allow";
  if (REVIEW_LOWER.some((re) => re.test(id))) return "review";
  return "deny";
}

const rank: Record<Verdict, number> = { allow: 0, review: 1, deny: 2 };
const best = (vs: Verdict[]): Verdict => vs.reduce((a, b) => (rank[a] <= rank[b] ? a : b));
const worst = (vs: Verdict[]): Verdict => vs.reduce((a, b) => (rank[a] >= rank[b] ? a : b));

class SyntaxErrorInExpression extends Error {}

/** Deeper nesting than this is denied rather than recursed into, so a hostile expression can't overflow the stack. */
export const MAX_DEPTH = 500;

/** Aliases containing spaces, rewritten to their SPDX id before tokenizing so they also work inside expressions. */
const SPACED_ALIASES = Object.entries(ALIASES)
  .filter(([alias]) => /\s/.test(alias))
  .map(([alias, id]) => {
    const pattern = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+");
    return [new RegExp(`(?<=^|[\\s()])${pattern}(?=$|[\\s()])`, "gi"), id] as const;
  });

/**
 * Recursive-descent parser for SPDX license expressions, with SPDX precedence: WITH binds tightest,
 * then AND, then OR; parentheses group. Operators are case-insensitive.
 *   or   := and ("OR" and)*
 *   and  := with ("AND" with)*
 *   with := atom ("WITH" exception-id)?
 *   atom := license-id | "(" or ")"
 */
function evaluate(tokens: string[]): Verdict {
  let i = 0;
  let depth = 0;
  const peek = () => tokens[i];
  const isOp = (t: string | undefined, op: string) => t !== undefined && t.toUpperCase() === op;
  const isId = (t: string | undefined): t is string =>
    t !== undefined && t !== "(" && t !== ")" && !["AND", "OR", "WITH"].includes(t.toUpperCase());

  const parseOr = (): Verdict => {
    const parts = [parseAnd()];
    while (isOp(peek(), "OR")) {
      i++;
      parts.push(parseAnd());
    }
    return best(parts);
  };
  const parseAnd = (): Verdict => {
    const parts = [parseWith()];
    while (isOp(peek(), "AND")) {
      i++;
      parts.push(parseWith());
    }
    return worst(parts);
  };
  const parseWith = (): Verdict => {
    const base = parseAtom();
    if (!isOp(peek(), "WITH")) return base;
    i++;
    if (!isId(peek())) throw new SyntaxErrorInExpression("WITH needs an exception id");
    i++;
    // A license exception may add permissions we haven't reviewed: never better than review.
    return worst(["review", base]);
  };
  const parseAtom = (): Verdict => {
    const t = peek();
    if (t === "(") {
      if (++depth > MAX_DEPTH) throw new SyntaxErrorInExpression("parentheses nested too deeply");
      i++;
      const inner = parseOr();
      depth--;
      if (peek() !== ")") throw new SyntaxErrorInExpression("unbalanced parentheses");
      i++;
      return inner;
    }
    if (!isId(t)) throw new SyntaxErrorInExpression("expected a license id");
    i++;
    return classifyId(t);
  };

  const verdict = parseOr();
  if (i !== tokens.length) throw new SyntaxErrorInExpression("unexpected trailing tokens");
  return verdict;
}

/**
 * Classify an SPDX expression. "A OR B" passes if either side passes; "A AND B" only if both do;
 * "A WITH exception" is at best review. Anything that doesn't parse is denied.
 */
export function classify(expression: string): Verdict {
  const expr = expression.trim();
  if (expr === "") return "deny";
  // Non-SPDX spellings like "Apache License 2.0" contain spaces: rewrite them to one token first.
  const spdx = SPACED_ALIASES.reduce((text, [re, id]) => text.replace(re, id), expr);
  const tokens = spdx.replace(/[()]/g, " $& ").split(/\s+/).filter(Boolean);
  try {
    return evaluate(tokens);
  } catch (error) {
    if (error instanceof SyntaxErrorInExpression) return "deny";
    throw error;
  }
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

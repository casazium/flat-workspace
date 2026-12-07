/**
 * The weekly check of Better Auth's own advisory list (decision 0018, "Upgrades"). The public advisory databases have
 * lagged its repository's advisories by weeks, so `pnpm audit` would miss them. This reads the repository's published
 * advisories and the versions pinned in pnpm-lock.yaml, and reports every advisory whose range covers a locked version
 * of `better-auth` or an `@better-auth/*` package.
 */
export type Advisory = {
  readonly ghsa_id: string;
  readonly summary?: string;
  readonly html_url?: string;
  readonly withdrawn_at?: string | null;
  readonly vulnerabilities: ReadonlyArray<{ readonly package: { readonly ecosystem: string; readonly name: string }; readonly vulnerable_version_range: string | null }> | null;
};
export type Finding = { readonly ghsa: string; readonly name: string; readonly version: string; readonly range: string; readonly url: string | undefined };

type Version = { readonly core: readonly [number, number, number]; readonly pre: ReadonlyArray<string | number> };

const VERSION = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseVersion(text: string): Version {
  const match = VERSION.exec(text.trim());
  if (match === null) throw new RangeError(`not a version: ${JSON.stringify(text)}`);
  const pre = match[4] === undefined ? [] : match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre };
}

/** Semantic-version precedence: negative, zero or positive, as `a` is lower, equal or higher. */
export function compare(a: string, b: string): number {
  const [x, y] = [parseVersion(a), parseVersion(b)];
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
  if (x.pre.length === 0 || y.pre.length === 0) return y.pre.length - x.pre.length;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    if (p === q) continue;
    if (typeof p === "number" && typeof q === "number") return p - q;
    if (typeof p === "number") return -1;
    if (typeof q === "number") return 1;
    return p < q ? -1 : 1;
  }
  return 0;
}

/**
 * Whether a version is in an advisory's range, as GitHub writes them: comma-separated conditions that all hold, such
 * as ">= 1.4.0, < 1.7.16" or "<= 1.6.20". A missing range counts as every version, so an unclear advisory fails the
 * check rather than passing it.
 */
export function inRange(range: string | null, version: string): boolean {
  if (range === null || range.trim() === "") return true;
  return range.split(",").every((part) => {
    const match = /^\s*(>=|<=|>|<|=)?\s*(\S+)\s*$/.exec(part);
    if (match === null) throw new RangeError(`not a version range: ${JSON.stringify(range)}`);
    const order = compare(version, match[2]!);
    switch (match[1]) {
      case ">=":
        return order >= 0;
      case "<=":
        return order <= 0;
      case ">":
        return order > 0;
      case "<":
        return order < 0;
      default:
        return order === 0;
    }
  });
}

const IS_BETTER_AUTH = /^(better-auth|@better-auth\/[a-z0-9-]+)$/;

/** The locked versions of better-auth and @better-auth/* packages, from the lockfile's `packages:` keys. */
export function lockedVersions(lock: string): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const match of lock.matchAll(/^ {2}'?((?:@better-auth\/[a-z0-9-]+)|better-auth)@([^(':\s]+)/gm)) {
    const [name, version] = [match[1]!, match[2]!];
    if (!found.has(name)) found.set(name, new Set());
    found.get(name)!.add(version);
  }
  return found;
}

/** Every published, unwithdrawn npm advisory that covers a locked version. */
export function findings(advisories: readonly Advisory[], locked: ReadonlyMap<string, ReadonlySet<string>>): Finding[] {
  const out: Finding[] = [];
  for (const advisory of advisories) {
    if (advisory.withdrawn_at) continue;
    for (const v of advisory.vulnerabilities ?? []) {
      if (v.package.ecosystem !== "npm" || !IS_BETTER_AUTH.test(v.package.name)) continue;
      for (const version of locked.get(v.package.name) ?? []) {
        if (inRange(v.vulnerable_version_range, version)) {
          out.push({ ghsa: advisory.ghsa_id, name: v.package.name, version, range: v.vulnerable_version_range ?? "every version", url: advisory.html_url });
        }
      }
    }
  }
  return out;
}

/** The report and exit code: 1 if any locked version is covered, or if the lockfile has no better-auth at all. */
export function check(advisories: readonly Advisory[], lock: string): { code: number; lines: string[] } {
  const locked = lockedVersions(lock);
  if (!locked.has("better-auth")) return { code: 1, lines: ["advisories: better-auth isn't in pnpm-lock.yaml; is this the right lockfile?"] };
  const found = findings(advisories, locked);
  const pinned = [...locked].map(([name, versions]) => `${name}@${[...versions].join(",")}`).join(" ");
  if (found.length === 0) return { code: 0, lines: [`advisories: ${advisories.length} checked; none covers ${pinned}`] };
  return { code: 1, lines: found.map((f) => `advisories: ${f.ghsa} covers ${f.name}@${f.version} (${f.range})${f.url ? ` ${f.url}` : ""}`) };
}

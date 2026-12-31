/**
 * The check of our main suppliers' own advisory lists: Better Auth's (decision 0018, "Upgrades") and PowerSync's
 * (decision 0202). The public advisory databases lag them by weeks, and our scan of images stops at high severity. This reads each repository's published advisories and
 * reports every one whose range covers a version we use.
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
  // Every part is read before any is judged, so one that can't be read isn't passed over behind one that is false.
  const parts = range.split(",").map((part) => {
    const match = /^\s*(>=|<=|>|<|=)?\s*(\S+)\s*$/.exec(part);
    if (match === null) throw new RangeError(`not a version range: ${JSON.stringify(range)}`);
    return { sign: match[1], order: compare(version, match[2]!) };
  });
  return parts.every(({ sign, order }) => {
    switch (sign) {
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

/** What we use of a supplier: package names and their versions. */
export type Versions = ReadonlyMap<string, ReadonlySet<string>>;

/** The locked versions of the packages a supplier's name covers, from the lockfile's `packages:` keys. */
export function lockedVersions(lock: string, ours: RegExp): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const match of lock.matchAll(/^ {2}'?((?:@[a-z0-9-]+\/)?[a-z0-9._-]+)@([^(':\s]+)/gm)) {
    const [name, version] = [match[1]!, match[2]!];
    if (!ours.test(name)) continue;
    if (!found.has(name)) found.set(name, new Set());
    found.get(name)!.add(version);
  }
  return found;
}

/** What is in the service's image, as `image-packages.mjs` lists it: PowerSync's own packages. */
export type Image = { readonly image: string; readonly packages: Readonly<Record<string, readonly string[]>> };

/** The tag of the PowerSync image our Dockerfile is built on. */
const imageTag = (dockerfile: string): string | undefined => /^FROM journeyapps\/powersync-service:([^\s@]+)/m.exec(dockerfile)?.[1];

export type Supplier = {
  readonly repo: string;
  /** The package that must be among the versions: without it, we looked in the wrong place. */
  readonly needs: string;
  readonly from: string;
  readonly versions: Versions;
  /** Why the versions can't be trusted, if they can't. */
  readonly wrong?: string;
  /** Whether we run what the repository releases as a whole, so an advisory that names no npm package can't be passed over. */
  readonly whole?: boolean;
};
export function suppliers(lock: string, dockerfile: string, image: Image): Supplier[] {
  const tag = imageTag(dockerfile);
  const recorded = "tools/advisories/src/powersync-image.json";
  const service: Supplier = {
    repo: "powersync-ja/powersync-service",
    needs: "@powersync/service-core",
    from: recorded,
    versions: new Map(Object.entries(image.packages).map(([name, all]) => [name, new Set(all)])),
    whole: true,
    ...(tag === image.image ? {} : { wrong: `deploy/staging/Dockerfile is built on PowerSync ${tag ?? "(none found)"}, and ${recorded} lists what is in ${image.image}; make it again as image-packages.mjs says` }),
  };
  return [
    { repo: "better-auth/better-auth", needs: "better-auth", from: "pnpm-lock.yaml", versions: lockedVersions(lock, /^(better-auth|@better-auth\/.+)$/) },
    { repo: "powersync-ja/powersync-js", needs: "@powersync/web", from: "pnpm-lock.yaml", versions: lockedVersions(lock, /^(@powersync\/.+|@journeyapps\/wa-sqlite)$/) },
    { repo: "powersync-ja/wa-sqlite", needs: "@journeyapps/wa-sqlite", from: "pnpm-lock.yaml", versions: lockedVersions(lock, /^@journeyapps\/wa-sqlite$/) },
    service,
  ];
}

/** Every version we use that an advisory covers; none for one that was withdrawn. */
export function findings(advisory: Advisory, versions: Versions): Finding[] {
  if (advisory.withdrawn_at) return [];
  return (advisory.vulnerabilities ?? [])
    .filter((v) => v.package.ecosystem === "npm")
    .flatMap((v) =>
      [...(versions.get(v.package.name) ?? [])]
        .filter((version) => inRange(v.vulnerable_version_range, version))
        .map((version) => ({ ghsa: advisory.ghsa_id, name: v.package.name, version, range: v.vulnerable_version_range ?? "every version", url: advisory.html_url })),
    );
}

export type Report = { readonly code: number; readonly lines: readonly string[] };

/** The report and exit code: 1 if a version we use is covered, or might be, or if what we use wasn't found at all. */
export function check(supplier: Supplier, advisories: readonly Advisory[]): Report {
  const { needs, from, versions, wrong } = supplier;
  if (wrong !== undefined) return { code: 1, lines: [`advisories: ${wrong}`] };
  if (!versions.has(needs)) return { code: 1, lines: [`advisories: ${needs} isn't in ${from}; is this the right file?`] };
  const lines = advisories.flatMap((a) => {
    const link = a.html_url ? ` ${a.html_url}` : "";
    try {
      const found = findings(a, versions).map((f) => `advisories: ${f.ghsa} covers ${f.name}@${f.version} (${f.range})${link}`);
      const npm = (a.vulnerabilities ?? []).some((v) => v.package.ecosystem === "npm");
      return supplier.whole && !npm && !a.withdrawn_at ? [`advisories: ${a.ghsa_id} names no npm package; read it to see whether it covers what we run${link}`] : found;
    } catch (error) {
      return [`advisories: ${a.ghsa_id} can't be compared with what we use (${(error as Error).message}); read it${link}`];
    }
  });
  if (lines.length > 0) return { code: 1, lines };
  const used = [...versions].map(([name, all]) => `${name}@${[...all].join(",")}`).join(" ");
  return { code: 0, lines: [`advisories: ${advisories.length} of ${supplier.repo} checked; none covers ${used}`] };
}

/** Checks every supplier at once. One whose advisories can't be had fails, and the others are still reported. */
export async function checkAll(all: readonly Supplier[], advisoriesOf: (repo: string) => Promise<readonly Advisory[]>): Promise<Report> {
  const reports = await Promise.all(
    all.map((s) =>
      advisoriesOf(s.repo).then(
        (advisories) => check(s, advisories),
        (error: unknown) => ({ code: 1, lines: [`advisories: ${s.repo}'s couldn't be read: ${(error as Error).message.trim()}`] }),
      ),
    ),
  );
  return { code: Math.max(...reports.map((r) => r.code)), lines: reports.flatMap((r) => r.lines) };
}

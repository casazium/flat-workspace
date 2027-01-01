import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { check, checkAll, compare, findings, inRange, lockedVersions, parseVersion, suppliers, type Advisory, type Image } from "./index.ts";

/** Advisories and lockfile text written for these tests, in the shapes GitHub's API and pnpm 10 use. */
const LOCK = `lockfileVersion: '9.0'

importers:

  apps/server:
    dependencies:
      better-auth:
        specifier: 1.7.29
        version: 1.7.29(pg@8.23.1)

packages:

  '@better-auth/core@1.7.29':
    resolution: {integrity: sha512-x}

  '@better-auth/utils@0.5.1':
    resolution: {integrity: sha512-y}

  better-auth@1.7.29:
    resolution: {integrity: sha512-z}

  '@journeyapps/wa-sqlite@2.0.10':
    resolution: {integrity: sha512-c}

  '@powersync/common@2.5.1':
    resolution: {integrity: sha512-a}

  '@powersync/web@2.7.1':
    resolution: {integrity: sha512-b}

  better-call@1.4.6:
    resolution: {integrity: sha512-w}

snapshots:

  '@better-auth/core@1.7.29(@better-auth/utils@0.5.1)(kysely@0.29.9)':
    dependencies: {}
`;

const advisory = (ghsa: string, name: string, range: string | null, extra: Partial<Advisory> = {}): Advisory => ({
  ghsa_id: ghsa,
  html_url: `https://github.com/better-auth/better-auth/security/advisories/${ghsa}`,
  withdrawn_at: null,
  vulnerabilities: [{ package: { ecosystem: "npm", name }, vulnerable_version_range: range }],
  ...extra,
});

const DOCKERFILE = `FROM node:24 AS web
# the ws that journeyapps/powersync-service:9.9.9 loads
FROM journeyapps/powersync-service:1.32.4@sha256:4b6e AS powersync
FROM powersync AS last
`;
const IMAGE: Image = { image: "1.32.4", packages: { "@powersync/service-core": ["1.32.4"], "@powersync/service-sync-rules": ["0.45.6"] } };
type Four = [ReturnType<typeof suppliers>[number], ReturnType<typeof suppliers>[number], ReturnType<typeof suppliers>[number], ReturnType<typeof suppliers>[number]];
const [auth, js, sqlite, service] = suppliers(LOCK, DOCKERFILE, IMAGE) as Four;
/** The service as it would be on another version of the image. */
const on = (core: string, rules = "0.45.6") =>
  suppliers(LOCK, DOCKERFILE.replace("1.32.4", core), { image: core, packages: { "@powersync/service-core": [core], "@powersync/service-sync-rules": [rules] } })[3]!;
const naming = (ghsa: string, ...packages: Array<[string, string]>): Advisory => ({
  ghsa_id: ghsa,
  vulnerabilities: packages.map(([name, range]) => ({ package: { ecosystem: "npm", name }, vulnerable_version_range: range })),
});

describe("positive", () => {
  it("reads what we use of each supplier, from where it is written", () => {
    expect([auth, js, sqlite, service].map((s) => s.repo)).toEqual(["better-auth/better-auth", "powersync-ja/powersync-js", "powersync-ja/wa-sqlite", "powersync-ja/powersync-service"]);
    expect(js.versions).toEqual(new Map([["@journeyapps/wa-sqlite", new Set(["2.0.10"])], ["@powersync/common", new Set(["2.5.1"])], ["@powersync/web", new Set(["2.7.1"])]]));
    expect(sqlite.versions).toEqual(new Map([["@journeyapps/wa-sqlite", new Set(["2.0.10"])]]));
    expect(service.versions).toEqual(new Map([["@powersync/service-core", new Set(["1.32.4"])], ["@powersync/service-sync-rules", new Set(["0.45.6"])]]));
  });

  it("holds our own files to that: the lockfile, the Dockerfile and what is listed of its image", () => {
    const file = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
    const real = JSON.parse(file("tools/advisories/src/powersync-image.json")) as Image;
    expect(suppliers(file("pnpm-lock.yaml"), file("deploy/staging/Dockerfile"), real).map((s) => check(s, []).code)).toEqual([0, 0, 0, 0]);
    // An image is released with the core of its own version, so a list made from another image shows.
    expect(real.packages["@powersync/service-core"]).toEqual([real.image]);
    expect(Object.keys(real.packages)).toEqual(expect.arrayContaining(["@powersync/service-sync-rules", "@powersync/service-module-postgres-storage", "@powersync/service-jpgwire"]));
  });

  it("fails for a PowerSync image an advisory covers, in the ways its ranges are written, and passes the release that fixes it", () => {
    const joins = advisory("GHSA-joins", "@powersync/service-core", "<=1.32.2");
    const all = [joins, naming("GHSA-one", ["@powersync/service-core", "=1.20.0"], ["@powersync/service-sync-rules", "=0.32.0"]), advisory("GHSA-span", "@powersync/service-core", ">=1.20.0, <1.26.0")];
    expect(check(service, all)).toEqual({ code: 0, lines: ["advisories: 3 of powersync-ja/powersync-service checked; none covers @powersync/service-core@1.32.4 @powersync/service-sync-rules@0.45.6"] });
    expect(check(on("1.32.2"), all).lines).toEqual([expect.stringContaining("GHSA-joins covers @powersync/service-core@1.32.2 (<=1.32.2)")]);
    expect(check(on("1.20.0", "0.32.0"), all).lines).toHaveLength(4);
    expect(check(on("1.26.0"), all).code).toBe(1);
    expect(check(on("1.32.3"), all).code).toBe(0);
  });

  it("reports every supplier, and fails if one does", async () => {
    const lists: Record<string, Advisory[]> = { "better-auth/better-auth": [advisory("GHSA-b", "better-auth", "< 9.0.0")] };
    const report = await checkAll([auth, js, sqlite, service], async (repo) => lists[repo] ?? []);
    expect(report.code).toBe(1);
    expect(report.lines).toEqual([expect.stringContaining("GHSA-b covers better-auth@1.7.29"), ...["powersync-js", "wa-sqlite", "powersync-service"].map((r) => expect.stringContaining(`0 of powersync-ja/${r} checked`))]);
    expect((await checkAll([auth, service], async () => [])).code).toBe(0);
  });

  it("fails for a PowerSync client package an advisory covers", () => {
    expect(check(js, [advisory("GHSA-js", "@powersync/common", "< 2.5.2")])).toMatchObject({ code: 1, lines: [expect.stringContaining("GHSA-js covers @powersync/common@2.5.1")] });
  });

  it("reads the locked versions of better-auth and its scoped packages, and nothing else", () => {
    expect(auth.versions).toEqual(
      new Map([
        ["@better-auth/core", new Set(["1.7.29"])],
        ["@better-auth/utils", new Set(["0.5.1"])],
        ["better-auth", new Set(["1.7.29"])],
      ]),
    );
  });

  it("passes when no advisory covers the pinned versions, and fails naming the one that does", () => {
    const fixed = [advisory("GHSA-aaaa", "better-auth", ">= 1.4.0, < 1.7.16"), advisory("GHSA-bbbb", "better-auth", "<= 1.6.20")];
    expect(check(auth, fixed)).toEqual({ code: 0, lines: ["advisories: 2 of better-auth/better-auth checked; none covers @better-auth/core@1.7.29 @better-auth/utils@0.5.1 better-auth@1.7.29"] });
    const open = [...fixed, advisory("GHSA-cccc", "@better-auth/core", "< 1.7.30")];
    expect(check(auth, open)).toEqual({ code: 1, lines: ["advisories: GHSA-cccc covers @better-auth/core@1.7.29 (< 1.7.30) https://github.com/better-auth/better-auth/security/advisories/GHSA-cccc"] });
  });

  it("orders versions by semantic-version precedence, pre-releases included", () => {
    const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.1.0", "2.0.0"];
    for (let i = 0; i + 1 < ordered.length; i++) {
      expect(compare(ordered[i]!, ordered[i + 1]!)).toBeLessThan(0);
      expect(compare(ordered[i + 1]!, ordered[i]!)).toBeGreaterThan(0);
    }
  });

  it("reads every operator GitHub writes", () => {
    expect(inRange("< 1.7.16", "1.7.15")).toBe(true);
    expect(inRange("<= 1.6.20", "1.6.20")).toBe(true);
    expect(inRange("> 1.0.0", "1.0.1")).toBe(true);
    expect(inRange(">= 1.3.7, < 1.7.16", "1.5.0")).toBe(true);
    expect(inRange("= 1.7.29", "1.7.29")).toBe(true);
    expect(inRange("1.7.29", "1.7.29")).toBe(true);
  });
});

describe("negative", () => {
  it("leaves out versions outside a range, by every operator", () => {
    expect(inRange("< 1.7.16", "1.7.16")).toBe(false);
    expect(inRange("<= 1.6.20", "1.6.21")).toBe(false);
    expect(inRange("> 1.0.0", "1.0.0")).toBe(false);
    expect(inRange(">= 1.3.7, < 1.7.16", "1.3.6")).toBe(false);
    expect(inRange("= 1.7.29", "1.7.30")).toBe(false);
  });

  it("refuses malformed versions and ranges rather than guessing", () => {
    for (const text of ["1.7", "1.7.x", "01.2.3", "", "latest"]) expect(() => parseVersion(text)).toThrow("not a version");
    expect(() => inRange(">= 1.0.0 < 2.0.0", "1.5.0")).toThrow();
    expect(() => inRange("~> 1.0.0", "1.0.0")).toThrow("not a version");
  });

  it("fails when a file doesn't have what we use", () => {
    const lines = (lock: string, dockerfile: string, image: Image) => suppliers(lock, dockerfile, image).map((s) => check(s, []).lines[0]);
    expect(lines("lockfileVersion: '9.0'\n", DOCKERFILE, { image: "1.32.4", packages: {} })).toEqual([
      "advisories: better-auth isn't in pnpm-lock.yaml; is this the right file?",
      "advisories: @powersync/web isn't in pnpm-lock.yaml; is this the right file?",
      "advisories: @journeyapps/wa-sqlite isn't in pnpm-lock.yaml; is this the right file?",
      "advisories: @powersync/service-core isn't in tools/advisories/src/powersync-image.json; is this the right file?",
    ]);
  });

  it("fails when the image was changed and the list of what is in it wasn't, or when there is no image", () => {
    const behind = suppliers(LOCK, DOCKERFILE.replace("1.32.4", "1.33.0"), IMAGE)[3]!;
    expect(check(behind, [])).toEqual({
      code: 1,
      lines: ["advisories: deploy/staging/Dockerfile is built on PowerSync 1.33.0, and tools/advisories/src/powersync-image.json lists what is in 1.32.4; make it again as image-packages.mjs says"],
    });
    expect(check(suppliers(LOCK, "FROM node:24\n# FROM journeyapps/powersync-service:1.32.4\n", IMAGE)[3]!, []).lines[0]).toContain("built on PowerSync (none found)");
  });

  it("reads every package an advisory names: one that covers ours isn't hidden by one that doesn't, or is no part of the image", () => {
    expect(check(service, [naming("GHSA-two", ["@powersync/service-core", "<1.26.0"], ["@powersync/service-sync-rules", "<=0.45.6"])]).lines).toEqual(["advisories: GHSA-two covers @powersync/service-sync-rules@0.45.6 (<=0.45.6)"]);
    expect(check(service, [advisory("GHSA-cl", "@powersync/service-client", "< 9.0.0")]).code).toBe(0);
    expect(check(js, [advisory("GHSA-rn", "@powersync/react-native", "< 9.0.0")]).code).toBe(0);
  });

  it("names an advisory whose range it can't read, and still reports the others", () => {
    const report = check(service, [advisory("GHSA-short", "@powersync/service-core", "<1.20"), advisory("GHSA-hit", "@powersync/service-core", "<2.0.0")]);
    expect(report.code).toBe(1);
    expect(report.lines).toEqual([expect.stringMatching(/GHSA-short can't be compared with what we use \(not a version: "1\.20"\); read it https:/), expect.stringContaining("GHSA-hit covers")]);
    // A part that is false doesn't excuse one that can't be read.
    expect(() => inRange("<1.0.0, junk", "1.32.4")).toThrow("not a version");
  });

  it("fails when one supplier's advisories can't be read, and still reports what the others found", async () => {
    const report = await checkAll([auth, js], async (repo) => {
      if (repo !== auth.repo) throw new Error("gh: Bad Gateway (HTTP 502)\n");
      return [advisory("GHSA-b", "better-auth", "< 9.0.0")];
    });
    expect(report).toEqual({ code: 1, lines: [expect.stringContaining("GHSA-b covers"), "advisories: powersync-ja/powersync-js's couldn't be read: gh: Bad Gateway (HTTP 502)"] });
    expect((await checkAll([js], () => Promise.reject(new Error("offline")))).code).toBe(1);
  });

  it("ignores withdrawn advisories, other ecosystems and other packages", () => {
    expect(
        [
          advisory("GHSA-w", "better-auth", "< 2.0.0", { withdrawn_at: "2026-11-01T00:00:00Z" }),
          { ghsa_id: "GHSA-p", vulnerabilities: [{ package: { ecosystem: "pip", name: "better-auth" }, vulnerable_version_range: "< 2.0.0" }] },
          advisory("GHSA-o", "better-call", "< 2.0.0"),
          advisory("GHSA-s", "@better-auth/stripe", "< 2.0.0"),
        ].flatMap((a) => findings(a, auth.versions)),
    ).toEqual([]);
  });
});

describe("edge cases", () => {
  it("asks for a service advisory that names no npm package to be read, unless it was withdrawn", () => {
    const docker: Advisory = { ghsa_id: "GHSA-d", vulnerabilities: [{ package: { ecosystem: "docker", name: "@powersync/service-core" }, vulnerable_version_range: null }] };
    const bare: Advisory = { ghsa_id: "GHSA-0", vulnerabilities: null };
    const empty: Advisory = { ghsa_id: "GHSA-1", vulnerabilities: [], html_url: "https://example.test/1" };
    expect(check(service, [docker, bare, empty, { ...bare, ghsa_id: "GHSA-gone", withdrawn_at: "2026-11-01T00:00:00Z" }])).toEqual({
      code: 1,
      lines: ["GHSA-d", "GHSA-0", "GHSA-1"].map((id) => `advisories: ${id} names no npm package; read it to see whether it covers what we run${id === "GHSA-1" ? " https://example.test/1" : ""}`),
    });
    expect(check(auth, [docker, bare]).code).toBe(0);
  });

  it("counts an advisory with no range as covering every version, and copes with no vulnerability list", () => {
    expect(inRange(null, "1.7.29")).toBe(true);
    expect(inRange("  ", "1.7.29")).toBe(true);
    const found = [advisory("GHSA-n", "better-auth", null), { ghsa_id: "GHSA-e", vulnerabilities: null }].flatMap((a) => findings(a, auth.versions));
    expect(found).toEqual([{ ghsa: "GHSA-n", name: "better-auth", version: "1.7.29", range: "every version", url: "https://github.com/better-auth/better-auth/security/advisories/GHSA-n" }]);
    expect(check(auth, [{ ghsa_id: "GHSA-u", vulnerabilities: [{ package: { ecosystem: "npm", name: "better-auth" }, vulnerable_version_range: null }] }]).lines).toEqual(["advisories: GHSA-u covers better-auth@1.7.29 (every version)"]);
  });

  it("treats a pre-release as below its release, so a beta range doesn't cover the release", () => {
    expect(inRange(">= 1.8.0-beta.0, < 1.8.0-beta.5", "1.7.29")).toBe(false);
    expect(inRange(">= 1.8.0-beta.0, < 1.8.0-beta.5", "1.8.0-beta.4")).toBe(true);
    expect(inRange("< 1.8.0", "1.8.0-beta.12")).toBe(true);
    expect(compare("1.0.0+build.5", "1.0.0")).toBe(0);
    expect(compare("v1.2.3", "1.2.3")).toBe(0);
    expect(compare("1.0.0-alpha.1", "1.0.0-alpha.1")).toBe(0);
  });

  it("checks every locked version when two are locked, and reports each match", () => {
    const two = `${LOCK}\n  better-auth@1.6.0:\n    resolution: {integrity: sha512-q}\n`;
    const locked = lockedVersions(two, /^better-auth$/);
    expect(locked).toEqual(new Map([["better-auth", new Set(["1.7.29", "1.6.0"])]]));
    expect(findings(advisory("GHSA-t", "better-auth", "< 1.7.30"), locked).map((f) => f.version)).toEqual(["1.7.29", "1.6.0"]);
  });
});

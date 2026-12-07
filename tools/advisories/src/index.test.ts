import { describe, expect, it } from "vitest";
import { check, compare, findings, inRange, lockedVersions, parseVersion, type Advisory } from "./index.ts";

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

describe("positive", () => {
  it("reads the locked versions of better-auth and its scoped packages, and nothing else", () => {
    expect(lockedVersions(LOCK)).toEqual(
      new Map([
        ["@better-auth/core", new Set(["1.7.29"])],
        ["@better-auth/utils", new Set(["0.5.1"])],
        ["better-auth", new Set(["1.7.29"])],
      ]),
    );
  });

  it("passes when no advisory covers the pinned versions, and fails naming the one that does", () => {
    const fixed = [advisory("GHSA-aaaa", "better-auth", ">= 1.4.0, < 1.7.16"), advisory("GHSA-bbbb", "better-auth", "<= 1.6.20")];
    expect(check(fixed, LOCK)).toEqual({ code: 0, lines: ["advisories: 2 checked; none covers @better-auth/core@1.7.29 @better-auth/utils@0.5.1 better-auth@1.7.29"] });
    const open = [...fixed, advisory("GHSA-cccc", "@better-auth/core", "< 1.7.30")];
    expect(check(open, LOCK)).toEqual({ code: 1, lines: ["advisories: GHSA-cccc covers @better-auth/core@1.7.29 (< 1.7.30) https://github.com/better-auth/better-auth/security/advisories/GHSA-cccc"] });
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

  it("fails when the lockfile has no better-auth", () => {
    expect(check([], "lockfileVersion: '9.0'\n")).toEqual({ code: 1, lines: ["advisories: better-auth isn't in pnpm-lock.yaml; is this the right lockfile?"] });
  });

  it("ignores withdrawn advisories, other ecosystems and other packages", () => {
    const locked = lockedVersions(LOCK);
    expect(
      findings(
        [
          advisory("GHSA-w", "better-auth", "< 2.0.0", { withdrawn_at: "2026-11-01T00:00:00Z" }),
          { ghsa_id: "GHSA-p", vulnerabilities: [{ package: { ecosystem: "pip", name: "better-auth" }, vulnerable_version_range: "< 2.0.0" }] },
          advisory("GHSA-o", "better-call", "< 2.0.0"),
          advisory("GHSA-s", "@better-auth/stripe", "< 2.0.0"),
        ],
        locked,
      ),
    ).toEqual([]);
  });
});

describe("edge cases", () => {
  it("counts an advisory with no range as covering every version, and copes with no vulnerability list", () => {
    expect(inRange(null, "1.7.29")).toBe(true);
    expect(inRange("  ", "1.7.29")).toBe(true);
    const found = findings([advisory("GHSA-n", "better-auth", null), { ghsa_id: "GHSA-e", vulnerabilities: null }], lockedVersions(LOCK));
    expect(found).toEqual([{ ghsa: "GHSA-n", name: "better-auth", version: "1.7.29", range: "every version", url: "https://github.com/better-auth/better-auth/security/advisories/GHSA-n" }]);
    expect(check([{ ghsa_id: "GHSA-u", vulnerabilities: [{ package: { ecosystem: "npm", name: "better-auth" }, vulnerable_version_range: null }] }], LOCK).lines).toEqual(["advisories: GHSA-u covers better-auth@1.7.29 (every version)"]);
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
    expect(lockedVersions(two).get("better-auth")).toEqual(new Set(["1.7.29", "1.6.0"]));
    expect(findings([advisory("GHSA-t", "better-auth", "< 1.7.30")], lockedVersions(two)).map((f) => f.version)).toEqual(["1.7.29", "1.6.0"]);
  });
});

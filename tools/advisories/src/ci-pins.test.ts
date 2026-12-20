import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Every action and tool image CI runs is pinned to exact contents (decision 0111): a tag can be moved to other code,
 * a commit or a digest can't. Each action's pin carries its release as a comment, which Dependabot keeps current.
 */
const workflow = readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8");
const uses = [...workflow.matchAll(/^\s*(?:-\s+)?uses:\s*(.+)$/gm)].map((m) => m[1]!.trim());
/** Image references: a name with a tag, as `image:` gives one or `docker run` takes one, its digest after if pinned. */
const images = [...workflow.matchAll(/(?:^\s*image:\s*|docker run[^\n]*?\s|^\s+)((?:[a-z0-9.-]+\/)*[a-z0-9.-]+:[A-Za-z0-9._-]+(?:@sha256:[0-9a-f]+)?)(?=\s|$)/gm)].map((m) => m[1]!);

describe("positive", () => {
  it("pins every action to a commit, with its release beside it", () => {
    expect(uses.length).toBeGreaterThan(5);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it("pins every tool image it runs to a digest", () => {
    const names = images.map((ref) => ref.split(":")[0]);
    expect(names).toEqual(expect.arrayContaining(["caddy", "ghcr.io/gitleaks/gitleaks", "ghcr.io/google/osv-scanner", "aquasec/trivy", "clamav/clamav-debian"]));
    for (const ref of images) expect(ref).toMatch(/@sha256:[0-9a-f]{64}$/);
  });
});

describe("negative", () => {
  it("has no action by tag or branch alone", () => {
    expect(workflow).not.toMatch(/uses:\s*[\w./-]+@(?:v\d+(?:\.\d+)*|main|master)\s*$/m);
  });
});

describe("edge cases", () => {
  it("pins each action to one commit everywhere it's used, so a release isn't half updated", () => {
    const byAction = new Map<string, Set<string>>();
    for (const u of uses) {
      const [action, rest] = u.split("@") as [string, string];
      const repo = action.split("/").slice(0, 2).join("/");
      byAction.set(repo, (byAction.get(repo) ?? new Set()).add(rest));
    }
    for (const [repo, pins] of byAction) expect([repo, pins.size]).toEqual([repo, 1]);
  });
});

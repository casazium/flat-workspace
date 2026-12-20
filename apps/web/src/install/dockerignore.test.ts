import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** What the image build never sees (deploy/staging/Dockerfile copies the whole context), read from its own file. */
const patterns = readFileSync(new URL("../../../../.dockerignore", import.meta.url), "utf8")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line !== "" && !line.startsWith("#"));

describe("positive", () => {
  it("keeps secrets, keys and machine-local settings out of the image", () => {
    expect(patterns).toEqual(expect.arrayContaining([".env", ".env.*", "**/*.env", "**/.envrc", "deploy/staging/.env", ".claude", ".git", "**/*.pem", "**/*.key", "**/*.p12"]));
  });

  it("keeps what's built on this machine out, so the image builds its own", () => {
    expect(patterns).toEqual(expect.arrayContaining(["**/node_modules", "**/dist", "**/coverage", "**/.turbo"]));
  });
});

describe("negative", () => {
  it("lets nothing back in: no pattern starts with !", () => {
    expect(patterns.filter((p) => p.startsWith("!"))).toEqual([]);
  });

  it("never leaves out what the image is built from", () => {
    for (const needed of ["apps", "packages", "powersync", "deploy", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) expect(patterns).not.toContain(needed);
  });
});

describe("edge cases", () => {
  it("matches keys in any folder, not only at the top", () => {
    for (const p of patterns.filter((x) => /\.(pem|key|p12|log)$|\*\.env$/.test(x))) expect(p.startsWith("**/")).toBe(true);
  });
});

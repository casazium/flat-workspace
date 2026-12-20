import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** A deploy file, read from the repository. */
const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");
const dockerfile = read("deploy/backup/files.Dockerfile");
const composes = { staging: read("deploy/staging/docker-compose.yml"), coolify: read("deploy/coolify/docker-compose.yml") };

/** A compose file's `backups` service, up to the next service or the top-level volumes. */
function backups(compose: string): string {
  const start = compose.indexOf("\n  backups:\n");
  expect(start).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const end = rest.search(/\n(?: {2}[a-z_-]+:\n|volumes:\n)/);
  return end === -1 ? rest : rest.slice(0, end);
}
/** The names under a compose file's top-level `volumes:`. */
function topVolumes(compose: string): string[] {
  const at = compose.indexOf("\nvolumes:\n");
  expect(at).toBeGreaterThan(-1);
  const names: string[] = [];
  for (const line of compose.slice(at + "\nvolumes:\n".length).split("\n")) {
    const match = /^ {2}([a-z_]+):\s*$/.exec(line);
    if (match === null) break;
    names.push(match[1]!);
  }
  return names;
}

describe("positive", () => {
  it("points restic's cache at a folder the service's user owns", () => {
    expect(dockerfile).toMatch(/^ENV RESTIC_CACHE_DIR=\/var\/cache\/restic$/m);
    expect(dockerfile).toMatch(/mkdir -p \/var\/cache\/restic && chown app:app \/var\/cache\/restic/);
  });

  it.each(Object.entries(composes))("keeps that folder on a volume of its own in the %s stack", (_, compose) => {
    expect(backups(compose)).toMatch(/volumes: \[[^\]]*\brestic_cache:\/var\/cache\/restic\b[^\]]*\]/);
    expect(topVolumes(compose)).toContain("restic_cache");
  });
});

describe("negative", () => {
  it("never turns restic's cache off", () => {
    for (const script of ["deploy/backup/files-backups.sh", "deploy/backup/backup-env.sh"]) expect(read(script)).not.toMatch(/--no-cache\b/);
  });

  it.each(Object.entries(composes))("shares the cache with no other service in the %s stack", (_, compose) => {
    expect(compose.match(/restic_cache:\/var\/cache\/restic/g)).toHaveLength(1);
  });
});

describe("edge cases", () => {
  it("sets the cache folder before the image stops being root, so it can be made and handed over", () => {
    expect(dockerfile.indexOf("RESTIC_CACHE_DIR")).toBeLessThan(dockerfile.lastIndexOf("USER app"));
    expect(dockerfile.indexOf("mkdir -p /var/cache/restic")).toBeLessThan(dockerfile.lastIndexOf("USER app"));
  });

  it("finds the backups service and the volumes in both stacks, so the checks above can't pass on nothing", () => {
    for (const compose of Object.values(composes)) {
      expect(backups(compose)).toMatch(/^ {2}backups:\n/);
      expect(topVolumes(compose)).toEqual(expect.arrayContaining(["pgdata", "attachments"]));
    }
  });
});

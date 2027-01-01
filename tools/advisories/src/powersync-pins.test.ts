import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The PowerSync we test is the PowerSync we deploy (decision 0200). apps/server reads its storage tables, so tests that
 * ran against another version would prove nothing about the one people use.
 */
const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");
const IMAGE = /journeyapps\/powersync-service:([^\s"'@]+)(@sha256:[0-9a-f]+)?/g;
const pins = (text: string) => [...text.matchAll(IMAGE)].map((m) => ({ version: m[1]!, digest: m[2] }));

const deployed = pins(read("deploy/staging/Dockerfile"));
const tested = pins(read("spikes/row-sync/docker-compose.yml"));
const bench = pins(read("spikes/row-sync/src/bench/m3/bin.ts"));

describe("positive", () => {
  it("deploys one released version, pinned to its contents", () => {
    expect(deployed).toEqual([{ version: expect.stringMatching(/^\d+\.\d+\.\d+$/), digest: expect.stringMatching(/^@sha256:[0-9a-f]{64}$/) }]);
  });

  it("tests and measures the version it deploys: the spike's, the product's, the browser tests' and the bench's", () => {
    // Digests too: Docker goes by the digest alone when there is one, so a new tag on an old digest is the old version.
    expect(tested).toEqual(Array(3).fill(deployed[0]));
    expect(bench).toEqual([deployed[0]]);
  });
});

describe("negative", () => {
  it("deploys PowerSync from the one image: neither deployment names another", () => {
    for (const path of ["deploy/staging/docker-compose.yml", "deploy/coolify/docker-compose.yml"]) {
      expect(read(path)).toContain("target: powersync");
      expect(pins(read(path))).toEqual([]);
    }
  });
});

describe("edge cases", () => {
  it("sees a tag that isn't a plain release, and an image with no digest", () => {
    expect(pins("image: journeyapps/powersync-service:1.32.2-next\nFROM journeyapps/powersync-service:latest AS x")).toEqual([
      { version: "1.32.2-next", digest: undefined },
      { version: "latest", digest: undefined },
    ]);
  });
});

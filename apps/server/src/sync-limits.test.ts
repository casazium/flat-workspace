import { readFileSync } from "node:fs";
import { MAX_DATABASES_PER_GUEST, MAX_RELATIONS_PER_GUEST, MAX_WORKSPACES_PER_USER } from "@workspace/access";
import { describe, expect, it } from "vitest";

/**
 * PowerSync sends a person past its limits nothing at all, so its limits (powersync/service.yaml) must hold the most our
 * own caps let one person have (decision 0201). What each thing costs was measured against the real service;
 * powersync-databases.test.ts syncs a person at every cap at once.
 */

const service = readFileSync(new URL("../../../powersync/service.yaml", import.meta.url), "utf8");
const LIMITS = ["max_parameter_query_results", "max_buckets_per_connection"] as const;

/** Whether the file sets both limits, under `api: parameters:`, to at least this many. */
function holds(yaml: string, most: number): boolean {
  const block = /^api:\n(?:(?: .*|#.*)?\n)*? {2}parameters:\n((?: {4}.*\n)+)/m.exec(yaml)?.[1] ?? "";
  return LIMITS.every((name) => Number(new RegExp(`^ {4}${name}: (\\d+)$`, "m").exec(block)?.[1] ?? 0) >= most);
}
/** A workspace a person is a member of costs two; a database shared with them two; a relation between those one. */
const most = 2 * MAX_WORKSPACES_PER_USER + 2 * MAX_DATABASES_PER_GUEST + MAX_RELATIONS_PER_GUEST;

describe("positive", () => {
  it("lets PowerSync serve someone at every one of our caps, with room for a stream more", () => {
    expect(most).toBe(2_400);
    expect(holds(service, most + 50)).toBe(true);
  });
});

describe("negative", () => {
  it("sees a limit that is missing, too low, or not where PowerSync reads it", () => {
    for (const name of LIMITS) {
      expect(holds(service.replace(new RegExp(`${name}: \\d+`), `${name}: ${most - 1}`), most), name).toBe(false);
      expect(holds(service.replace(new RegExp(` {4}${name}: \\d+\n`), ""), most), name).toBe(false);
    }
    expect(holds(service.replace("api:", "other:"), most)).toBe(false);
  });
});

describe("edge cases", () => {
  it("accepts exactly as many as needed, and nothing of an empty file", () => {
    const exact = LIMITS.reduce((yaml, name) => yaml.replace(new RegExp(`${name}: \\d+`), `${name}: ${most}`), service);
    expect(holds(exact, most)).toBe(true);
    expect(holds(exact, most + 1)).toBe(false);
    expect(holds("", 1)).toBe(false);
  });
});

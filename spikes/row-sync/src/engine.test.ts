import { describe, expect, it } from "vitest";
import { sameRows, timed, until } from "./engine.ts";
import { generateRows } from "./seed.ts";

const rows = generateRows({ workspaceId: "ws", databaseId: "db", count: 5, assignees: ["a"] });

describe("until", () => {
  describe("positive", () => {
    it("returns at once when the condition already holds", async () => {
      expect(await until(() => true, "x", 100, { now: () => 0 })).toBe(0);
    });

    it("polls until the condition holds and reports elapsed time", async () => {
      let calls = 0;
      let t = 0;
      const ms = await until(() => ++calls === 3, "third call", 1_000, { now: () => (t += 10), sleep: async () => {} });
      expect(calls).toBe(3);
      expect(ms).toBeGreaterThan(0);
    });

    it("accepts an async condition", async () => {
      expect(await until(async () => true, "x", 10)).toBeGreaterThanOrEqual(0);
    });
  });

  describe("negative", () => {
    it("throws with the label when time runs out", async () => {
      let t = 0;
      await expect(until(() => false, "the moon", 50, { now: () => (t += 20), sleep: async () => {} })).rejects.toThrow(
        "timed out after 50 ms waiting for the moon",
      );
    });

    it("rejects a negative timeout or non-positive interval", async () => {
      await expect(until(() => true, "x", -1)).rejects.toThrow(RangeError);
      await expect(until(() => true, "x", 10, { intervalMs: 0 })).rejects.toThrow(RangeError);
      await expect(until(() => true, "x", Number.NaN)).rejects.toThrow(RangeError);
    });

    it("propagates an error thrown by the condition", async () => {
      await expect(
        until(
          () => {
            throw new Error("boom");
          },
          "x",
          10,
        ),
      ).rejects.toThrow("boom");
    });
  });

  describe("edge cases", () => {
    it("with a zero timeout, checks exactly once", async () => {
      let calls = 0;
      await expect(until(() => (calls++, false), "x", 0, { now: () => 0 })).rejects.toThrow(/timed out/);
      expect(calls).toBe(1);
    });

    it("waits with the real clock and sleep by default", async () => {
      let flips = 0;
      const ms = await until(() => ++flips > 2, "x", 1_000, { intervalMs: 5 });
      expect(ms).toBeGreaterThanOrEqual(5);
    });
  });
});

describe("sameRows", () => {
  describe("positive", () => {
    it("ignores order", () => {
      expect(sameRows(rows, [...rows].reverse())).toBe(true);
    });
  });

  describe("negative", () => {
    it("detects a missing row, an extra row and a changed field", () => {
      expect(sameRows(rows, rows.slice(1))).toBe(false);
      expect(sameRows(rows.slice(1), rows)).toBe(false);
      expect(sameRows(rows, rows.map((r, i) => (i === 2 ? { ...r, title: "changed" } : r)))).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("treats two empty lists as the same, and null vs missing value as different", () => {
      expect(sameRows([], [])).toBe(true);
      expect(sameRows([rows[0]!], [{ ...rows[0]!, assignee: null }])).toBe(rows[0]!.assignee === null);
    });

    it("detects duplicates hiding a missing row", () => {
      expect(sameRows([rows[0]!, rows[0]!], [rows[0]!, rows[1]!])).toBe(false);
    });

    it("doesn't mutate its inputs", () => {
      const copy = [...rows].reverse();
      sameRows(rows, copy);
      expect(copy[0]).toBe(rows[4]);
    });
  });
});

describe("timed", () => {
  describe("positive", () => {
    it("returns the value and the elapsed time", async () => {
      let t = 0;
      expect(await timed(async () => 42, () => (t += 7))).toEqual({ ms: 7, value: 42 });
    });
  });

  describe("negative", () => {
    it("propagates a failure", async () => {
      await expect(timed(async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    });
  });

  describe("edge cases", () => {
    it("uses the real clock by default", async () => {
      expect((await timed(async () => undefined)).ms).toBeGreaterThanOrEqual(0);
    });
  });
});

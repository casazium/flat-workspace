import { describe, expect, it } from "vitest";
import { generateRows, MAX_ROWS, openHighPriority, STATUSES, WORLD, type Row } from "./seed.ts";

const opts = { workspaceId: "ws-a", databaseId: "db-a", count: 10_000, assignees: ["alice", "bob"] };
const row = (over: Partial<Row>): Row => ({
  id: "x",
  workspace_id: "ws",
  database_id: "db",
  title: "t",
  status: "todo",
  priority: 3,
  due_date: "2026-01-01",
  assignee: "alice",
  position: 0,
  ...over,
});

describe("generateRows", () => {
  describe("positive", () => {
    it("generates the 10,000-row benchmark database with unique ids and positions", () => {
      const rows = generateRows(opts);
      expect(rows).toHaveLength(10_000);
      expect(new Set(rows.map((r) => r.id)).size).toBe(10_000);
      expect(rows.map((r) => r.position)).toEqual(rows.map((_, i) => i));
    });

    it("produces values the schema's CHECK constraints accept", () => {
      // One check over the rows that break a rule, not four per row: 40,000 calls to expect took over 5 s on a busy
      // CI runner with coverage on.
      const broken = generateRows(opts).filter(
        (r) =>
          !STATUSES.includes(r.status) ||
          !(r.priority >= 0 && r.priority <= 3) ||
          (r.due_date !== null && !/^2026-\d{2}-\d{2}$/.test(r.due_date)) ||
          (r.assignee !== null && !opts.assignees.includes(r.assignee)),
      );
      expect(broken).toEqual([]);
    });

    it("mixes every status and priority, with some missing due dates and assignees", () => {
      const rows = generateRows(opts);
      expect(new Set(rows.map((r) => r.status))).toEqual(new Set(STATUSES));
      expect(new Set(rows.map((r) => r.priority))).toEqual(new Set([0, 1, 2, 3]));
      expect(rows.some((r) => r.due_date === null)).toBe(true);
      expect(rows.some((r) => r.assignee === null)).toBe(true);
    });

    it("is deterministic per seed", () => {
      expect(generateRows({ ...opts, count: 500, seed: 9 })).toEqual(generateRows({ ...opts, count: 500, seed: 9 }));
    });
  });

  describe("negative", () => {
    it.each([[-1], [1.5], [MAX_ROWS + 1], [Number.NaN]])("rejects count %s", (count) => {
      expect(() => generateRows({ ...opts, count })).toThrow(RangeError);
    });

    it("rejects an empty assignee list and blank or spaced ids", () => {
      expect(() => generateRows({ ...opts, assignees: [] })).toThrow(/assignee/);
      expect(() => generateRows({ ...opts, workspaceId: "" })).toThrow(/ids/);
      expect(() => generateRows({ ...opts, databaseId: "db a" })).toThrow(/ids/);
    });

    it("differs across seeds", () => {
      expect(generateRows({ ...opts, count: 200, seed: 1 })).not.toEqual(generateRows({ ...opts, count: 200, seed: 2 }));
    });
  });

  describe("edge cases", () => {
    it("generates nothing for count 0 and one row for count 1", () => {
      expect(generateRows({ ...opts, count: 0 })).toEqual([]);
      expect(generateRows({ ...opts, count: 1 })).toHaveLength(1);
    });

    it("accepts the maximum count", () => {
      expect(generateRows({ ...opts, count: MAX_ROWS })).toHaveLength(MAX_ROWS);
    });

    it("works with a single assignee", () => {
      const rows = generateRows({ ...opts, count: 300, assignees: ["solo"] });
      expect(new Set(rows.map((r) => r.assignee))).toEqual(new Set(["solo", null]));
    });

    it("keeps ids unique across databases generated with the same seed", () => {
      const a = generateRows({ ...opts, count: 50 });
      const b = generateRows({ ...opts, databaseId: "db-b", count: 50 });
      expect(new Set([...a, ...b].map((r) => r.id)).size).toBe(100);
    });

    it("keeps due dates inside 2026, including the year's last day boundary", () => {
      const dates = generateRows(opts).flatMap((r) => (r.due_date ? [r.due_date] : []));
      expect(dates.every((d) => d >= "2026-01-01" && d <= "2026-12-31")).toBe(true);
    });
  });
});

describe("openHighPriority", () => {
  describe("positive", () => {
    it("keeps open, high-priority rows and sorts by due date, then position", () => {
      const rows = [
        row({ id: "late", due_date: "2026-05-01", position: 1 }),
        row({ id: "early", due_date: "2026-01-02", position: 2 }),
        row({ id: "tie-b", due_date: "2026-03-01", position: 9 }),
        row({ id: "tie-a", due_date: "2026-03-01", position: 3 }),
        row({ id: "doing", status: "doing", due_date: "2026-02-01", position: 4 }),
      ];
      expect(openHighPriority(rows).map((r) => r.id)).toEqual(["early", "doing", "tie-a", "tie-b", "late"]);
    });

    it("filters by assignee when asked", () => {
      const rows = [row({ id: "a", assignee: "alice" }), row({ id: "b", assignee: "bob", position: 1 })];
      expect(openHighPriority(rows, { assignees: ["bob"] }).map((r) => r.id)).toEqual(["b"]);
    });

    it("returns a sizeable, non-trivial result on the benchmark database", () => {
      const result = openHighPriority(generateRows(opts));
      expect(result.length).toBeGreaterThan(1500);
      expect(result.length).toBeLessThan(3500);
    });
  });

  describe("negative", () => {
    it("drops done and blocked rows, and priorities below 2", () => {
      const rows = [row({ id: "done", status: "done" }), row({ id: "blocked", status: "blocked" }), row({ id: "p1", priority: 1 })];
      expect(openHighPriority(rows)).toEqual([]);
    });

    it("drops unassigned rows when filtering by assignee", () => {
      expect(openHighPriority([row({ assignee: null })], { assignees: ["alice"] })).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("puts rows with no due date last, in position order", () => {
      const rows = [row({ id: "n2", due_date: null, position: 2 }), row({ id: "d", due_date: "2026-12-31", position: 9 }), row({ id: "n1", due_date: null, position: 1 })];
      expect(openHighPriority(rows).map((r) => r.id)).toEqual(["d", "n1", "n2"]);
    });

    it("includes priority exactly 2 and excludes 1 (the boundary)", () => {
      expect(openHighPriority([row({ id: "two", priority: 2 }), row({ id: "one", priority: 1 })]).map((r) => r.id)).toEqual(["two"]);
    });

    it("returns nothing for no rows, or an empty assignee filter", () => {
      expect(openHighPriority([])).toEqual([]);
      expect(openHighPriority([row({})], { assignees: [] })).toEqual([]);
    });

    it("doesn't mutate its input", () => {
      const rows = [row({ id: "b", due_date: "2026-02-01" }), row({ id: "a", due_date: "2026-01-01" })];
      openHighPriority(rows);
      expect(rows.map((r) => r.id)).toEqual(["b", "a"]);
    });
  });
});

describe("WORLD", () => {
  describe("positive", () => {
    it("has alice and bob in ws-a and carol only in ws-b", () => {
      const ws = (u: string) => WORLD.members.filter((m) => m.user_id === u).map((m) => m.workspace_id);
      expect(ws("alice")).toEqual(["ws-a"]);
      expect(ws("bob")).toEqual(["ws-a"]);
      expect(ws("carol")).toEqual(["ws-b"]);
    });
  });

  describe("negative", () => {
    it("gives no user of ws-a any membership in ws-b, so a leak is detectable", () => {
      const inA = new Set(WORLD.members.filter((m) => m.workspace_id === "ws-a").map((m) => m.user_id));
      expect(WORLD.members.filter((m) => m.workspace_id === "ws-b" && inA.has(m.user_id))).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("lists assignees who are members of their workspace", () => {
      const members = (w: string) => WORLD.members.filter((m) => m.workspace_id === w).map((m) => m.user_id);
      expect(WORLD.assigneesA.every((u) => members("ws-a").includes(u))).toBe(true);
      expect(WORLD.assigneesB.every((u) => members("ws-b").includes(u))).toBe(true);
    });
  });
});

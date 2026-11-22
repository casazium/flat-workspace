/**
 * Deterministic test data for Spike B, written in-house (CLAUDE.md: fixtures).
 *
 * Two workspaces: "ws-a" holds the 10,000-row database the benchmark reads; "ws-b" holds rows that
 * users of ws-a must never receive, which is how the permission tests detect leaks.
 */
export const STATUSES = ["todo", "doing", "done", "blocked"] as const;
export type Status = (typeof STATUSES)[number];

export type Row = {
  id: string;
  workspace_id: string;
  database_id: string;
  title: string;
  status: Status;
  priority: number;
  /** ISO date (YYYY-MM-DD) or null. */
  due_date: string | null;
  assignee: string | null;
  position: number;
};

export type Member = { workspace_id: string; user_id: string; role: "owner" | "admin" | "member" | "guest" };

export const MAX_ROWS = 200_000;

/** mulberry32: same seed, same data. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["Plan", "Review", "Launch", "Budget", "Client", "Draft", "Notes", "Design", "Metric", "Hiring", "Sprint", "Risk"];
const DAY_MS = 86_400_000;
const START = Date.UTC(2026, 0, 1);

export type RowOptions = { workspaceId: string; databaseId: string; count: number; assignees: readonly string[]; seed?: number };

export function generateRows({ workspaceId, databaseId, count, assignees, seed = 1 }: RowOptions): Row[] {
  if (!Number.isInteger(count) || count < 0 || count > MAX_ROWS) throw new RangeError(`count must be an integer from 0 to ${MAX_ROWS}`);
  if (assignees.length === 0) throw new RangeError("at least one assignee is required");
  if (!/^\S+$/.test(workspaceId) || !/^\S+$/.test(databaseId)) throw new RangeError("ids must be non-empty with no whitespace");
  const random = rng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  return Array.from({ length: count }, (_, i) => {
    const hasDue = random() < 0.85;
    const hasAssignee = random() < 0.9;
    return {
      id: `${databaseId}-r${i}`,
      workspace_id: workspaceId,
      database_id: databaseId,
      title: `${pick(WORDS)} ${pick(WORDS).toLowerCase()} ${i}`,
      status: pick(STATUSES),
      priority: Math.floor(random() * 4),
      due_date: hasDue ? new Date(START + Math.floor(random() * 365) * DAY_MS).toISOString().slice(0, 10) : null,
      assignee: hasAssignee ? pick(assignees) : null,
      position: i,
    };
  });
}

export type QueryOptions = { assignees?: readonly string[] };

/**
 * The benchmark's view, as a plain reference implementation: open, high-priority work, soonest due first.
 *   WHERE status IN ('todo', 'doing') AND priority >= 2 [AND assignee IN (…)]
 *   ORDER BY due_date ASC NULLS LAST, position ASC
 * Each engine's result must equal this, so the benchmark checks correctness as well as speed.
 */
export function openHighPriority(rows: readonly Row[], { assignees }: QueryOptions = {}): Row[] {
  const allowed = assignees ? new Set(assignees) : undefined;
  return rows
    .filter((r) => (r.status === "todo" || r.status === "doing") && r.priority >= 2)
    .filter((r) => !allowed || (r.assignee !== null && allowed.has(r.assignee)))
    .sort((a, b) => {
      if (a.due_date !== b.due_date) {
        if (a.due_date === null) return 1;
        if (b.due_date === null) return -1;
        return a.due_date < b.due_date ? -1 : 1;
      }
      return a.position - b.position;
    });
}

/** The spike's fixed world: who belongs where. */
export const WORLD = {
  workspaces: [
    { id: "ws-a", name: "Agency" },
    { id: "ws-b", name: "Other company" },
  ],
  members: [
    { workspace_id: "ws-a", user_id: "alice", role: "owner" },
    { workspace_id: "ws-a", user_id: "bob", role: "member" },
    { workspace_id: "ws-b", user_id: "carol", role: "owner" },
  ] satisfies Member[],
  assigneesA: ["alice", "bob"],
  assigneesB: ["carol"],
} as const;

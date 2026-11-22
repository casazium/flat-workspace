import type { Row } from "./seed.ts";

/**
 * What Spike B needs from a sync engine, so the same scenarios run against Zero, PowerSync and a
 * reference fake. Each engine adapter wraps one client for one signed-in user.
 */
export type RowPatch = Partial<Pick<Row, "title" | "status" | "priority" | "due_date" | "assignee" | "position">>;

export interface SyncClient {
  readonly engine: string;
  readonly userId: string;
  /** Resolves once the client holds a complete first copy of what the user may read. */
  waitForInitialSync(timeoutMs: number): Promise<void>;
  /** Every row currently on the client, in any order. */
  allRows(): Promise<Row[]>;
  /** The benchmark view: status todo/doing, priority >= 2, due date asc (nulls last), then position. */
  openHighPriority(): Promise<Row[]>;
  /** Write through the engine's normal path (queued while offline). */
  updateRow(id: string, patch: RowPatch): Promise<void>;
  /** Stop syncing without losing local data or queued writes. */
  goOffline(): Promise<void>;
  goOnline(): Promise<void>;
  /** Writes made on this client that the server hasn't confirmed yet. */
  pendingWrites(): Promise<number>;
  close(): Promise<void>;
}

/** The server side of a scenario: direct access to Postgres, bypassing any engine. */
export interface Backend {
  /** Rows a user may read according to Postgres (the ground truth). */
  rowsVisibleTo(userId: string): Promise<Row[]>;
  row(id: string): Promise<Row | undefined>;
  removeMember(workspaceId: string, userId: string): Promise<void>;
  addMember(workspaceId: string, userId: string): Promise<void>;
  /** An edit made outside any client, as another service or an admin might. */
  updateRowDirect(id: string, patch: RowPatch): Promise<void>;
}

/** Poll until the condition holds. Returns the elapsed milliseconds, or throws with the label on timeout. */
export async function until(
  condition: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs: number,
  { intervalMs = 20, now = () => performance.now(), sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = {},
): Promise<number> {
  if (!(timeoutMs >= 0) || !(intervalMs > 0)) throw new RangeError("timeoutMs must be >= 0 and intervalMs > 0");
  const start = now();
  for (;;) {
    if (await condition()) return now() - start;
    if (now() - start >= timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    await sleep(intervalMs);
  }
}

/** Same rows regardless of order: compares by id, then every field. */
export function sameRows(a: readonly Row[], b: readonly Row[]): boolean {
  if (a.length !== b.length) return false;
  const byId = (rows: readonly Row[]) => [...rows].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return JSON.stringify(byId(a)) === JSON.stringify(byId(b));
}

/** Time an async step. */
export async function timed<T>(step: () => Promise<T>, now: () => number = () => performance.now()): Promise<{ ms: number; value: T }> {
  const start = now();
  const value = await step();
  return { ms: now() - start, value };
}

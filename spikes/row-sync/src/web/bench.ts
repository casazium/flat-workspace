import type { AbstractPowerSyncDatabase, PowerSyncBackendConnector } from "@powersync/common";

/**
 * The browser half of the M2 measurement (docs/design/m2-sync.md, PR 1): what a page does with `@powersync/web` once
 * it is open. Kept free of browser globals so it runs in Vitest against a fake database; `bin.ts` wires it to the real
 * one.
 */

/** Spike B's reference view (src/seed.ts `openHighPriority`), as the SQL the Node client runs. */
export const VIEW_SQL = `SELECT id, workspace_id, database_id, title, status, priority, due_date, assignee, position FROM db_row
  WHERE status IN ('todo', 'doing') AND priority >= 2
  ORDER BY due_date IS NULL, due_date, position`;

export type BenchDb = Pick<AbstractPowerSyncDatabase, "init" | "connect" | "waitForFirstSync" | "getAll" | "get" | "execute" | "getUploadQueueStats">;
export type Clock = { now: () => number; sleep: (ms: number) => Promise<void> };
export type SyncOptions = { queryRuns: number; writeId: string; timeoutMs: number; clock: Clock };

export type QueryTimes = { first: number; samples: number[]; resultRows: number; fingerprint: string };
export type SyncResult = {
  /** Loading SQLite and opening the local database. */
  openMs: number;
  /** From connect() to the first complete sync of every row. */
  initialSyncMs: number;
  rows: number;
  query: QueryTimes;
  /** The local UPDATE, as the app would see it. */
  localWriteMs: number;
  /** From the local UPDATE until the upload queue is empty: the write has reached Postgres. */
  uploadMs: number;
};
export type ReopenResult = { openMs: number; firstQueryMs: number; rows: number; fingerprint: string };

/** A short, order-sensitive digest of row ids (FNV-1a, 32 bits), so the runner can check the page's view against Postgres. */
export function fingerprint(ids: readonly string[]): string {
  let hash = 0x811c9dc5;
  for (const id of ids) {
    for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ 0x1f, 0x01000193) >>> 0; // separator, so ["ab", "c"] differs from ["a", "bc"]
  }
  return `${ids.length}:${hash.toString(16).padStart(8, "0")}`;
}

async function timed<T>(clock: Clock, fn: () => Promise<T>): Promise<[T, number]> {
  const start = clock.now();
  const value = await fn();
  return [value, clock.now() - start];
}

export async function runQueries(db: BenchDb, runs: number, clock: Clock): Promise<QueryTimes> {
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError("queryRuns must be a whole number of at least 1");
  const [first, firstMs] = await timed(clock, () => db.getAll<{ id: string }>(VIEW_SQL));
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) samples.push((await timed(clock, () => db.getAll<{ id: string }>(VIEW_SQL)))[1]);
  return { first: firstMs, samples, resultRows: first.length, fingerprint: fingerprint(first.map((r) => r.id)) };
}

async function countRows(db: BenchDb): Promise<number> {
  return (await db.get<{ n: number }>("SELECT count(*) AS n FROM db_row")).n;
}

/** Polls until the condition holds; throws with the label once `timeoutMs` has passed. */
export async function until(condition: () => Promise<boolean>, label: string, timeoutMs: number, clock: Clock, everyMs = 5): Promise<void> {
  const deadline = clock.now() + timeoutMs;
  while (!(await condition())) {
    if (clock.now() >= deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`);
    await clock.sleep(everyMs);
  }
}

/** A fresh device: open, sync everything, run the view, then make one edit and wait for it to upload. */
export async function syncRun(db: BenchDb, connector: PowerSyncBackendConnector, { queryRuns, writeId, timeoutMs, clock }: SyncOptions): Promise<SyncResult> {
  const [, openMs] = await timed(clock, () => db.init());
  const [, initialSyncMs] = await timed(clock, async () => {
    await db.connect(connector, { crudUploadThrottleMs: 0, retryDelayMs: 200 });
    const signal = AbortSignal.timeout(timeoutMs);
    await db.waitForFirstSync({ signal });
    if (signal.aborted) throw new Error(`no first sync within ${timeoutMs} ms`);
  });
  const rows = await countRows(db);
  const query = await runQueries(db, queryRuns, clock);
  const [written, localWriteMs] = await timed(clock, () =>
    db.execute("UPDATE db_row SET title = ? WHERE id = ? RETURNING id", [`edited ${clock.now()}`, writeId]),
  );
  if ((written.rows?.length ?? 0) !== 1) throw new Error(`row ${writeId} isn't on this device`);
  const [, uploadMs] = await timed(clock, () => until(async () => (await db.getUploadQueueStats()).count === 0, "the edit to upload", timeoutMs, clock));
  return { openMs, initialSyncMs, rows, query, localWriteMs, uploadMs: localWriteMs + uploadMs };
}

/** The same device opening again with no network: how soon the view shows from the local copy. */
export async function reopenRun(db: BenchDb, clock: Clock): Promise<ReopenResult> {
  const start = clock.now();
  await db.init();
  const openMs = clock.now() - start;
  const view = await db.getAll<{ id: string }>(VIEW_SQL);
  const firstQueryMs = clock.now() - start;
  return { openMs, firstQueryMs, rows: await countRows(db), fingerprint: fingerprint(view.map((r) => r.id)) };
}

/** A fixed amount of CPU work, timed. Run on the page and in a worker, it shows whether a CPU throttle reaches workers. */
export function spin(iterations: number, now: () => number): { ms: number; result: number } {
  if (!Number.isInteger(iterations) || iterations < 1) throw new RangeError("iterations must be a whole number of at least 1");
  const start = now();
  let x = 0;
  for (let i = 0; i < iterations; i++) x = (x + Math.sqrt(i) * 31) % 1_000_003;
  return { ms: now() - start, result: x };
}

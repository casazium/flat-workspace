import type pg from "pg";
import { column, PowerSyncDatabase, Schema, Table } from "@powersync/node";
import { databaseUrl, migrate, newPool } from "@workspace/db";
import { DEV_POWERSYNC_SECRET, DEV_SECRET, issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import {
  BULK_DELAY_MS,
  STARTUP_RETRY_MS,
  STARTUP_TRIES,
  BULK_ROWS,
  defragment,
  requestCompaction,
  isFragmented,
  measureBuckets,
  MIN_STUCK,
  msUntilUtc,
  startStorageJobs,
  summarize,
  SYNCED_TABLES,
  type BucketStats,
  type Timer,
} from "./compaction.ts";
import { readConfig } from "./config.ts";

/**
 * PowerSync's storage kept small (M2 PR 9c): the measure, defragmentation, and the churn test of decision 0006's
 * condition 1. Like powersync.test.ts, it needs `powersync-app` (spikes/row-sync/docker-compose.yml), writes to the
 * database it replicates under ids unique to this run, and compacts with the service's own command, run in its
 * container. Exact counts use made-up buckets written straight into the storage tables, under names no stream makes.
 */

const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const STORAGE_URL = process.env["POWERSYNC_STORAGE_URL"] ?? "postgres://spike:spike-local-only@127.0.0.1:54329/powersync_app_storage";
const COMPOSE = new URL("../../../spikes/row-sync/docker-compose.yml", import.meta.url).pathname;
const WAIT_MS = 30_000;
const app = newPool(databaseUrl(), 4);
const storage = newPool(STORAGE_URL, 2);
const run = randomBytes(4).toString("hex");
const id = (name: string) => `${name}_${run}`;
let group: number;

/**
 * PowerSync's own compaction of one bucket, by its full storage name (without the `N#` prefix it compacts nothing). In
 * the compose file's `powersync-app`, or in POWERSYNC_CONTAINER when the service under test runs elsewhere.
 */
async function compact(bucket: string): Promise<void> {
  const container = process.env["POWERSYNC_CONTAINER"];
  const where = container === undefined ? ["compose", "-f", COMPOSE, "exec", "-T", "powersync-app"] : ["exec", container];
  await promisify(execFile)("docker", [...where, "node", "service/lib/entry.js", "compact", "-b", bucket], { timeout: 60_000 });
}

/** A timer that only records what it was asked to schedule, so a test runs each job when it chooses. */
function recordingTimer(): { timer: Timer; scheduled: Array<{ ms: number; run: () => void; cancelled: boolean }> } {
  const scheduled: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const timer: Timer = (ms, run) => {
    const entry = { ms, run, cancelled: false };
    scheduled.push(entry);
    return () => void (entry.cancelled = true);
  };
  return { timer, scheduled };
}
/** Waits until `done` holds: a scheduled run defragments first, which measures every bucket and takes its time. */
async function eventually(done: () => boolean): Promise<void> {
  const deadline = Date.now() + WAIT_MS;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the scheduled run");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** How many of a bucket's operations are MOVEs, which compaction leaves in place of superseded PUTs. */
async function moves(bucket: string): Promise<number> {
  return (await storage.query<{ n: number }>("SELECT count(*)::int AS n FROM powersync.bucket_data WHERE bucket_name = $1 AND op = 'MOVE'", [bucket])).rows[0]!.n;
}

/** One bucket's counts, once `ready` accepts them (replication is asynchronous). */
async function statsOnce(bucket: string, ready: (s: BucketStats) => boolean): Promise<BucketStats> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const [stats] = await measureBuckets(storage, [bucket]);
    if (stats !== undefined && ready(stats)) return stats;
    if (Date.now() > deadline) throw new Error(`timed out waiting on ${bucket}: last saw ${JSON.stringify(stats)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * How many of `bucket`'s operations a fresh device signed in as `user` downloads: those PowerSync sends on the sync
 * stream before its first checkpoint is complete. (The checkpoint's own count is a progress figure the running service
 * caches, so it still shows the old number after a compaction run in another process; checksums are unchanged by
 * compaction, so clients don't depend on it.)
 */
async function downloadCount(user: string, bucket: string): Promise<number> {
  const token = issueToken({ sub: user, name: user }, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE });
  const abort = new AbortController();
  const response = await fetch(`${SERVICE}/sync/stream`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}", signal: abort.signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let count = 0;
  let listed = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the sync stream ended before its first checkpoint was complete");
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split("\n");
      pending = lines.pop()!;
      for (const line of lines.filter((l) => l.trim() !== "")) {
        const message = JSON.parse(line) as {
          checkpoint?: { buckets: Array<{ bucket: string }> };
          data?: { bucket: string; data: unknown[] };
          checkpoint_complete?: unknown;
        };
        if (message.checkpoint) listed = message.checkpoint.buckets.some((b) => b.bucket === bucket);
        if (message.data?.bucket === bucket) count += message.data.data.length;
        if (message.checkpoint_complete !== undefined) {
          if (!listed) throw new Error(`${user}'s checkpoint has no ${bucket}`);
          return count;
        }
      }
    }
  } finally {
    abort.abort();
  }
}

const schema = new Schema({ page: new Table({ workspace_id: column.text, title: column.text }) });
const devices: Array<{ db: PowerSyncDatabase; dir: string }> = [];
/** A fresh device's pages in `workspace`, once it has synced. */
async function freshDevicePages(user: string, workspace: string, ready: (rows: Array<{ id: string; title: string }>) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "fw-compact-"));
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: `${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } } });
  devices.push({ db, dir });
  await db.init();
  await db.connect({ fetchCredentials: async () => ({ endpoint: SERVICE, token: issueToken({ sub: user, name: user }, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }) }), uploadData: async () => {} }, { retryDelayMs: 200 });
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const rows = await db.getAll<{ id: string; title: string }>("SELECT id, title FROM page WHERE workspace_id = ? ORDER BY id", [workspace]);
    if (ready(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`timed out waiting on ${user}'s pages: last saw ${rows.length}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A workspace with one owner and one page; answers the owner and the workspace's bucket for members. */
async function workspace(name: string): Promise<{ ws: string; owner: string; page: string; bucket: string }> {
  const [ws, owner, page] = [id(`w${name}`), id(`u${name}`), id(`p${name}`)];
  await app.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [owner]);
  await app.query("INSERT INTO app.profile (user_id, name) VALUES ($1, 'Owner')", [owner]);
  await app.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Churn')", [ws]);
  await app.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [ws, owner]);
  await app.query("INSERT INTO app.page (id, workspace_id, title, sort_key, created_by) VALUES ($1, $2, 'kept', 'a', $3)", [page, ws, owner]);
  return { ws, owner, page, bucket: `${group}#member_workspaces|0["${ws}"]` };
}

/** A made-up bucket in the storage tables: `ops` in order, each [op, table, row]. */
const fakeBuckets: string[] = [];
async function fakeBucket(name: string, ops: Array<[string, string, string]>): Promise<string> {
  const bucket = `test_${run}|${name}`;
  fakeBuckets.push(bucket);
  await storage.query(
    `INSERT INTO powersync.bucket_data (group_id, bucket_name, op_id, op, table_name, row_id, checksum)
     SELECT $1, $2, n, op, t, r, 0 FROM unnest($3::text[], $4::text[], $5::text[]) WITH ORDINALITY AS o(op, t, r, n)`,
    [group, bucket, ops.map((o) => o[0]), ops.map((o) => o[1]), ops.map((o) => o[2])],
  );
  return bucket;
}
/** `n` rows added and removed: 2n operations. */
const churn = (n: number, table = "page"): Array<[string, string, string]> => Array.from({ length: n }, (_, i): Array<[string, string, string]> => [["PUT", table, `gone${i}`], ["REMOVE", table, `gone${i}`]]).flat();
const silentLog = () => {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, log: { info: (m: string) => lines.push(m), error: (m: string) => errors.push(m) } };
};

beforeAll(async () => {
  const live = await fetch(`${SERVICE}/probes/liveness`).then(
    (r) => r.ok,
    () => false,
  );
  if (!live) throw new Error(`PowerSync isn't reachable at ${SERVICE}: migrate, then start powersync-app (CLAUDE.md, "Commands")`);
  await migrate(app);
  group = (await storage.query<{ id: number }>("SELECT id FROM powersync.sync_rules WHERE state = 'ACTIVE' ORDER BY id DESC LIMIT 1")).rows[0]!.id;
});

afterAll(async () => {
  for (const { db, dir } of devices) {
    await db.disconnectAndClear().catch(() => {});
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  await storage.query("DELETE FROM powersync.bucket_data WHERE bucket_name = ANY($1)", [fakeBuckets]);
  await app.end();
  await storage.end();
});

describe("positive", () => {
  it("compaction alone folds churn when every live row comes after it", async () => {
    const { ws, owner, page, bucket } = await workspace("churn");
    for (let i = 1; i <= 300; i++) await app.query("UPDATE app.page SET title = $2 WHERE id = $1", [page, `title ${i}`]);
    // Everything else in the bucket changes after the churn too, so no live row is older than it.
    await app.query("UPDATE app.workspace SET name = 'Churned' WHERE id = $1", [ws]);
    await app.query("UPDATE app.workspace_member SET role = 'owner' WHERE workspace_id = $1", [ws]);
    const before = await statsOnce(bucket, (s) => s.operations >= 302 && s.stuck === 0);
    // The workspace, its member, the member's name (a copy on the membership, migration 0014) and the page.
    expect(before.liveRows).toBe(4);
    expect(await downloadCount(owner, bucket)).toBeGreaterThanOrEqual(300);

    await compact(bucket);
    const after = await statsOnce(bucket, (s) => s.operations < 300);
    // One PUT per live row, and at most one CLEAR for everything before them.
    expect(after.operations).toBeLessThanOrEqual(after.liveRows + 1);
    expect(after.stuck).toBe(0);
    expect(await downloadCount(owner, bucket)).toBeLessThanOrEqual(after.liveRows + 1);
    expect(await freshDevicePages(owner, ws, (rows) => rows.length === 1)).toEqual([{ id: page, title: "title 300" }]);
  }, 120_000);

  it("ordinary editing sticks behind the workspace's row, and the nightly sequence brings first sync back to one operation per row", async () => {
    const { ws, owner, page, bucket } = await workspace("edits");
    for (let i = 1; i <= 1_200; i++) await app.query("UPDATE app.page SET title = $2 WHERE id = $1", [page, `title ${i}`]);
    // The first PUTs of the workspace, the member, their name and the page, then the 1,200 edits: wait for all of them,
    // since a slow runner can still be replicating the last few when the count first passes 1,200.
    const before = await statsOnce(bucket, (s) => s.operations >= 1_204);
    expect(before.operations).toBe(1_204);
    expect(await downloadCount(owner, bucket)).toBeGreaterThanOrEqual(1_200);

    // Compaction alone: the old PUTs become MOVEs, but they follow the workspace's row, so none are folded.
    await compact(bucket);
    expect(await moves(bucket)).toBeGreaterThanOrEqual(1_199);
    const compacted = (await measureBuckets(storage, [bucket]))[0]!;
    expect(compacted.operations).toBe(before.operations);
    expect(isFragmented(compacted)).toBe(true);

    // The nightly sequence: defragmentation at 02:30, then PowerSync's compaction at 03:00.
    expect(await defragment(app, storage, { only: [bucket] })).toEqual({ buckets: [bucket], rows: 4, unknownTables: [] });
    await statsOnce(bucket, (s) => s.stuck === 0);
    await compact(bucket);
    const after = await statsOnce(bucket, (s) => s.operations <= s.liveRows + 1);
    expect(after).toMatchObject({ liveRows: 4, stuck: 0 });
    expect(await downloadCount(owner, bucket)).toBeLessThanOrEqual(5);
    expect(await freshDevicePages(owner, ws, (rows) => rows.length === 1)).toEqual([{ id: page, title: "title 1200" }]);
  }, 120_000);

  it("defragments rows added and deleted behind rows that never change", async () => {
    const { ws, owner, page, bucket } = await workspace("frag");
    const base = await statsOnce(bucket, (s) => s.liveRows === 4);
    // Pages added and deleted after the long-lived rows: compaction can't fold their operations.
    await app.query("INSERT INTO app.page (id, workspace_id, title, sort_key) SELECT $1 || g, $2, 'brief', 'b' FROM generate_series(1, 700) AS g", [id("brief"), ws]);
    await app.query("DELETE FROM app.page WHERE id LIKE $1", [`${id("brief")}%`]);
    await statsOnce(bucket, (s) => s.operations >= base.operations + 1_400);
    await compact(bucket);
    // Compaction ran (the added pages' PUTs became MOVEs), and their operations are still there.
    expect(await moves(bucket)).toBeGreaterThanOrEqual(700);
    const stuck = await statsOnce(bucket, (s) => s.stuck >= 1_400);
    expect(isFragmented(stuck)).toBe(true);

    const done = await defragment(app, storage, { only: [bucket] });
    expect(done).toEqual({ buckets: [bucket], rows: 4, unknownTables: [] });
    await statsOnce(bucket, (s) => s.stuck === 0);
    await compact(bucket);
    const after = await statsOnce(bucket, (s) => s.operations <= s.liveRows + 1);
    expect(after).toMatchObject({ liveRows: 4, stuck: 0 });
    expect(isFragmented(after)).toBe(false);
    expect(await downloadCount(owner, bucket)).toBeLessThanOrEqual(5);
    expect(await freshDevicePages(owner, ws, (rows) => rows.length >= 1)).toEqual([{ id: page, title: "kept" }]);
  }, 120_000);

  it("measures live rows, and stuck operations as those following the oldest live row", async () => {
    // a and b live; c replaced (MOVE stands for its old PUT); d added and removed after a.
    const bucket = await fakeBucket("exact", [
      ["MOVE", "page", "c"],
      ["PUT", "page", "a"],
      ["PUT", "page", "d"],
      ["REMOVE", "page", "d"],
      ["PUT", "page", "b"],
      ["PUT", "page", "c"],
    ]);
    expect(await measureBuckets(storage, [bucket])).toEqual([{ bucket, operations: 6, liveRows: 3, stuck: 2 }]);
  });

  it("serves the latest measure on GET /api/health, as totals only", async () => {
    const summary = summarize([{ bucket: "secret-name", operations: 10, liveRows: 4, stuck: 0 }], new Date("2026-12-08T04:00:00Z"));
    const server = buildApp({ pool: app, tokenSecret: DEV_SECRET, production: false, storageHealth: () => summary });
    const response = await server.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ok: true,
      database: "up",
      powersync: { buckets: 1, operations: 10, liveRows: 4, opsPerRow: 2.5, stuck: 0, fragmentedBuckets: 0, measuredAt: "2026-12-08T04:00:00.000Z" },
      malwareScanner: { scanner: "off", signaturesDays: null },
      removedFiles: "off",
    });
    expect(response.body).not.toContain("secret-name");
    // Through the proxy, which always sets the client's address: whether it's up, and nothing more.
    const outside = await server.inject({ method: "GET", url: "/api/health", headers: { "x-real-ip": "203.0.113.9" } });
    expect([outside.statusCode, outside.json()]).toEqual([200, { ok: true, database: "up" }]);
    const empty = await server.inject({ method: "GET", url: "/api/health", headers: { "x-real-ip": "" } });
    expect(empty.json()).toEqual({ ok: true, database: "up" });
    await server.close();
  });

  it("measures at start, then schedules defragmentation at 02:30 and the measure at 04:00 UTC", async () => {
    const scheduled: Array<{ ms: number; run: () => void }> = [];
    const timer: Timer = (ms, runIt) => {
      scheduled.push({ ms, run: runIt });
      return () => {};
    };
    const { lines, log } = silentLog();
    const jobs = startStorageJobs(app, storage, { log, timer });
    // The schedule is set as the jobs start, so it's compared with the times then: the first measure can take seconds.
    const expected = [msUntilUtc(2, 30), msUntilUtc(4, 0)];
    const first = await jobs.measure();
    expect(first?.buckets).toBeGreaterThan(0);
    expect(jobs.latest()).toEqual(first);
    expect(lines.some((l) => l.startsWith("powersync storage: ") && l.includes("live rows"))).toBe(true);
    expect(scheduled.map((s) => s.ms)).toEqual(expected.map((ms) => expect.closeTo(ms, -4)));
    jobs.stop();
  });

  it("reads POWERSYNC_STORAGE_URL when it is set", () => {
    expect(readConfig({ POWERSYNC_STORAGE_URL: STORAGE_URL }).powersyncStorageUrl).toBe(STORAGE_URL);
  });

  it("after bulk writes to databases, defragments and asks for one compaction BULK_DELAY_MS later, however many writes follow", async () => {
    const { timer, scheduled } = recordingTimer();
    const { lines, log } = silentLog();
    let asked = 0;
    const jobs = startStorageJobs(app, storage, { log, timer, compact: async () => void asked++ });
    expect(scheduled).toHaveLength(2);
    jobs.rowsWritten(BULK_ROWS - 1);
    expect(scheduled).toHaveLength(2);
    jobs.rowsWritten(1);
    jobs.rowsWritten(5_000);
    expect(scheduled.map((s) => s.ms).slice(2)).toEqual([BULK_DELAY_MS]);
    scheduled[2]!.run();
    await eventually(() => lines.includes("powersync storage: asked for a compaction after bulk writes"));
    expect(asked).toBe(1);
    // The count starts again after a run.
    jobs.rowsWritten(BULK_ROWS - 1);
    expect(scheduled).toHaveLength(3);
    jobs.rowsWritten(1);
    expect(scheduled).toHaveLength(4);
    jobs.stop();
  });

  it("asks for a compaction by writing the file powersync-compact watches, newer each time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fw-compact-"));
    try {
      const file = join(dir, "requested");
      await requestCompaction(file);
      const first = statSync(file).mtimeMs;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await requestCompaction(file);
      expect(statSync(file).mtimeMs).toBeGreaterThan(first);
      expect(readFileSync(file, "utf8")).toMatch(/^\d{4}-\d{2}-\d{2}T.+Z\n$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(readConfig({ COMPACT_REQUEST_FILE: "/var/lib/compact/requested" }).compactRequestFile).toBe("/var/lib/compact/requested");
  });
});

describe("negative", () => {
  it("doesn't defragment while another server holds the lock", async () => {
    const holder = await app.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('flat-workspace.defragment'))");
      expect(await defragment(app, storage, { only: [] })).toBeNull();
      const { lines, log } = silentLog();
      const jobs = startStorageJobs(app, storage, { log, timer: () => () => {} });
      expect(await jobs.defragment()).toBeNull();
      expect(lines).toContain("powersync storage: another server is defragmenting");
      jobs.stop();
    } finally {
      await holder.query("SELECT pg_advisory_unlock(hashtext('flat-workspace.defragment'))");
      holder.release();
    }
  });

  it("refuses a bad batch size and bad times", async () => {
    await expect(defragment(app, storage, { maxBuckets: 0 })).rejects.toThrow("maxBuckets");
    await expect(defragment(app, storage, { maxBuckets: 1.5 })).rejects.toThrow("maxBuckets");
    expect(() => msUntilUtc(24, 0)).toThrow("hour");
    expect(() => msUntilUtc(-1, 0)).toThrow("hour");
    expect(() => msUntilUtc(1.5, 0)).toThrow("hour");
    expect(() => msUntilUtc(0, 60)).toThrow("minute");
  });

  it("reports unknown tables and rewrites nothing for them", async () => {
    const bucket = await fakeBucket("unknown", [["PUT", "mystery", "m1"], ...churn(MIN_STUCK)]);
    expect(await defragment(app, storage, { only: [bucket] })).toEqual({ buckets: [bucket], rows: 0, unknownTables: ["mystery"] });
    const { errors, log } = silentLog();
    const jobs = startStorageJobs(app, storage, { log, timer: () => () => {} });
    await jobs.defragment();
    jobs.stop();
    // The scheduled run covers every bucket, this made-up one included.
    expect(errors).toContain("powersync storage: buckets name tables defragmentation doesn't know");
  });

  it("answers 503 on GET /api/health when the database doesn't, and logs a failed measure without losing the last one", async () => {
    const dead = newPool("postgres://nobody:nothing@127.0.0.1:1/none", 1);
    const server = buildApp({ pool: dead, tokenSecret: DEV_SECRET, production: false });
    const response = await server.inject({ method: "GET", url: "/api/health" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ ok: false, database: "down", powersync: null, malwareScanner: { scanner: "off", signaturesDays: null }, removedFiles: "off" });
    const outside = await server.inject({ method: "GET", url: "/api/health", headers: { "x-real-ip": "203.0.113.9" } });
    expect([outside.statusCode, outside.json()]).toEqual([503, { ok: false, database: "down" }]);
    await server.close();

    const { timer, scheduled } = recordingTimer();
    const { errors, log } = silentLog();
    const jobs = startStorageJobs(dead, dead, { log, timer });
    expect(await jobs.measure()).toBeNull();
    expect(await jobs.defragment()).toBeNull();
    expect(errors).toEqual(expect.arrayContaining(["powersync storage: measuring failed", "powersync storage: defragmenting failed"]));
    expect(jobs.latest()).toBeNull();
    // The failed first measure is retried in a minute, beside the two daily runs.
    await eventually(() => scheduled.length === 3);
    expect(scheduled.filter((e) => e.ms === STARTUP_RETRY_MS)).toHaveLength(1);
    // A failed daily run re-arms its schedule.
    scheduled.find((e) => e.ms !== STARTUP_RETRY_MS)!.run();
    await eventually(() => scheduled.length === 4);
    jobs.stop();
    await dead.end();
  });

  it("logs a failed request for a compaction, and keeps counting writes", async () => {
    const { timer, scheduled } = recordingTimer();
    const { errors, log } = silentLog();
    const jobs = startStorageJobs(app, storage, { log, timer, compact: () => requestCompaction("/nonexistent-dir/requested") });
    jobs.rowsWritten(BULK_ROWS);
    scheduled[2]!.run();
    await eventually(() => errors.includes("powersync storage: asking for a compaction failed"));
    jobs.rowsWritten(BULK_ROWS);
    expect(scheduled).toHaveLength(4);
    jobs.stop();
  });

  it("ignores counts of no rows, negative ones and non-numbers, and refuses a relative COMPACT_REQUEST_FILE", () => {
    const { timer, scheduled } = recordingTimer();
    const jobs = startStorageJobs(app, storage, { log: silentLog().log, timer });
    for (const n of [0, -BULK_ROWS * 2, Number.NaN]) jobs.rowsWritten(n);
    jobs.rowsWritten(BULK_ROWS - 1);
    expect(scheduled).toHaveLength(2);
    jobs.stop();
    expect(() => readConfig({ COMPACT_REQUEST_FILE: "compact/requested" })).toThrow(/absolute/);
    expect(readConfig({ COMPACT_REQUEST_FILE: "" }).compactRequestFile).toBeNull();
  });

  it("refuses a POWERSYNC_STORAGE_URL that isn't a Postgres address, and treats an empty one as unset", () => {
    expect(() => readConfig({ POWERSYNC_STORAGE_URL: "mysql://x" })).toThrow("POWERSYNC_STORAGE_URL");
    expect(() => readConfig({ POWERSYNC_STORAGE_URL: "postgres://" })).toThrow("POWERSYNC_STORAGE_URL");
    expect(readConfig({ POWERSYNC_STORAGE_URL: "" }).powersyncStorageUrl).toBeNull();
    expect(readConfig({}).powersyncStorageUrl).toBeNull();
  });
});

describe("edge cases", () => {
  it("retries a first measure that fails, as when PowerSync hasn't made its tables yet, until one succeeds", async () => {
    // The storage's first query fails, as it does before PowerSync's first start has made powersync.sync_rules.
    let calls = 0;
    const early = { query: (...args: Parameters<pg.Pool["query"]>) => (calls++ === 0 ? Promise.reject(new Error('relation "powersync.sync_rules" does not exist')) : storage.query(...args)), connect: () => storage.connect() } as unknown as pg.Pool;
    const { timer, scheduled } = recordingTimer();
    const { errors, log } = silentLog();
    const jobs = startStorageJobs(app, early, { log, timer });
    await eventually(() => scheduled.some((e) => e.ms === STARTUP_RETRY_MS));
    expect(errors).toContain("powersync storage: measuring failed");
    expect(jobs.latest()).toBeNull();
    scheduled.find((e) => e.ms === STARTUP_RETRY_MS)!.run();
    await eventually(() => jobs.latest() !== null);
    expect(jobs.latest()!.buckets).toBeGreaterThan(0);
    // A success schedules no further retry.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(scheduled.filter((e) => e.ms === STARTUP_RETRY_MS)).toHaveLength(1);
    jobs.stop();
  });

  it("stops retrying the first measure after STARTUP_TRIES, and stop cancels a pending retry", async () => {
    const dead = newPool("postgres://nobody:nothing@127.0.0.1:1/none", 1);
    const { timer, scheduled } = recordingTimer();
    const { log } = silentLog();
    const jobs = startStorageJobs(dead, dead, { log, timer });
    const retries = () => scheduled.filter((e) => e.ms === STARTUP_RETRY_MS);
    for (let n = 1; n < STARTUP_TRIES; n++) {
      await eventually(() => retries().length === n);
      retries()[n - 1]!.run();
    }
    // The last try fails too, and schedules nothing more.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(retries()).toHaveLength(STARTUP_TRIES - 1);
    jobs.stop();
    await dead.end();

    const again = newPool("postgres://nobody:nothing@127.0.0.1:1/none", 1);
    const second = recordingTimer();
    const stopping = startStorageJobs(again, again, { log, timer: second.timer });
    await eventually(() => second.scheduled.some((e) => e.ms === STARTUP_RETRY_MS));
    stopping.stop();
    expect(second.scheduled.every((e) => e.cancelled)).toBe(true);
    await again.end();
  });

  it("counts nothing stuck in a bucket with no live rows, and nothing for buckets that don't exist", async () => {
    const bucket = await fakeBucket("empty", churn(MIN_STUCK * 2));
    expect(await measureBuckets(storage, [bucket])).toEqual([{ bucket, operations: MIN_STUCK * 4, liveRows: 0, stuck: 0 }]);
    expect(await measureBuckets(storage, [`test_${run}|nowhere`])).toEqual([]);
    expect(summarize([])).toMatchObject({ buckets: 0, operations: 0, liveRows: 0, opsPerRow: null, stuck: 0, fragmentedBuckets: 0 });
  });

  it("calls a bucket fragmented only past both limits", () => {
    const at = (stuck: number, liveRows: number) => isFragmented({ bucket: "b", operations: stuck + liveRows, liveRows, stuck });
    expect(at(MIN_STUCK, 0)).toBe(false);
    expect(at(MIN_STUCK + 1, 0)).toBe(true);
    expect(at(MIN_STUCK + 1, MIN_STUCK + 1)).toBe(false);
    expect(at(MIN_STUCK + 2, MIN_STUCK + 1)).toBe(true);
  });

  it("rewrites the most stuck buckets first, up to the batch size", async () => {
    const less = await fakeBucket("less", [["PUT", "page", "x"], ...churn(MIN_STUCK)]);
    const more = await fakeBucket("more", [["PUT", "page", "y"], ...churn(MIN_STUCK + 50)]);
    expect((await defragment(app, storage, { only: [less, more], maxBuckets: 1 }))?.buckets).toEqual([more]);
    expect((await defragment(app, storage, { only: [less, more], maxBuckets: 2 }))?.buckets).toEqual([more, less]);
  });

  it("schedules a run at the very minute for the next day, and across the end of a month", () => {
    expect(msUntilUtc(2, 30, new Date("2026-12-08T02:30:00.000Z"))).toBe(24 * 3600_000);
    expect(msUntilUtc(2, 30, new Date("2026-12-08T02:29:59.000Z"))).toBe(1_000);
    expect(msUntilUtc(0, 0, new Date("2026-12-31T23:59:00.000Z"))).toBe(60_000);
    expect(msUntilUtc(4, 0, new Date("2026-12-08T04:00:00.001Z"))).toBe(24 * 3600_000 - 1);
  });

  it("stops: no run is scheduled after stop, and a run in flight doesn't re-arm", async () => {
    const scheduled: Array<() => void> = [];
    let cancelled = 0;
    const jobs = startStorageJobs(app, storage, { log: silentLog().log, timer: (_ms, runIt) => (scheduled.push(runIt), () => void cancelled++) });
    expect(scheduled).toHaveLength(2);
    jobs.stop();
    expect(cancelled).toBe(2);
    scheduled[1]!();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(scheduled).toHaveLength(2);
  });

  it("cancels a pending run after bulk writes on stop, takes no writes after it, and without a compactor only defragments", async () => {
    const { timer, scheduled } = recordingTimer();
    const { lines, errors, log } = silentLog();
    const jobs = startStorageJobs(app, storage, { log, timer });
    // Run directly, to the end: no compactor is asked, and none is called and fails.
    await jobs.afterBulk();
    expect(lines).not.toContain("powersync storage: asked for a compaction after bulk writes");
    expect(errors).not.toContain("powersync storage: asking for a compaction failed");
    jobs.rowsWritten(BULK_ROWS);
    expect(scheduled).toHaveLength(3);
    jobs.stop();
    expect(scheduled[2]!.cancelled).toBe(true);
    jobs.rowsWritten(BULK_ROWS);
    expect(scheduled).toHaveLength(3);
  });

  it("knows every table the streams sync, so defragmentation can rewrite each", () => {
    const config = readFileSync(new URL("../../../powersync/sync-config.yaml", import.meta.url), "utf8");
    const named = new Set<string>();
    for (const match of config.matchAll(/FROM app\.(\w+)(?: AS (\w+))?/g)) {
      const local = match[2] ?? match[1]!;
      named.add(local);
      // Rewriting a row means rewriting the table the stream reads it from (M2 PR 13b moved legacy_member), or one
      // whose trigger rewrites it (a name's copies on memberships, migration 0014).
      const target = SYNCED_TABLES[local];
      expect([target?.table, target?.copies], local).toContain(`app.${match[1]}`);
    }
    expect([...named].sort()).toEqual(Object.keys(SYNCED_TABLES).sort());
  });
});

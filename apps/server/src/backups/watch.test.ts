import { testDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { backupProblems, BACKUP_RUN_KEEP_DAYS, CHECK_MISSED_HOURS, MISSED_HOURS, pruneBackupRuns, REMIND_EVERY_MS, RESOLVED_AFTER_MS, watchBackups } from "./watch.ts";

/**
 * Watching the backups (M7 PR 5; decision 0093): what the server emails the operator about, from the runs the backup
 * jobs record and from Postgres's archiver, which the test database has off, so it's stood in for where it matters.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());
/** What the live stand-in's archiver says now: tests change it between looks. */
const archiverNow: Partial<Archiver> = {};
beforeEach(async () => {
  await pool.query("DELETE FROM meta.backup_run");
  for (const key of Object.keys(archiverNow)) delete archiverNow[key as keyof Archiver];
});

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2027-03-10T12:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const GB = 1024 ** 3;

async function run(kind: string, ok: boolean, finished: Date, detail = ""): Promise<void> {
  await pool.query("INSERT INTO meta.backup_run (kind, ok, started_at, finished_at, detail) VALUES ($1, $2, $3, $3, $4)", [kind, ok, finished, detail]);
}
/** Every kind succeeded `hours` ago. */
const allRan = (hours: number) => allRanAt(ago(hours));
async function allRanAt(at: Date): Promise<void> {
  for (const kind of ["pgbackrest_diff", "pg_dump", "files", "files_check", "prune"]) await run(kind, true, at);
}

type Archiver = { mode: string; failing: boolean; last_failed_wal: string | null; last_failed_time: Date | null };
/** The database, with Postgres's archiver and write-ahead log stood in for. */
function standIn(archiver: Partial<Archiver> = {}, wal: number | Error = 1024): Pick<pg.ClientBase, "query"> {
  return {
    query: (async (text: string, values?: unknown[]) => {
      if (text.includes("pg_stat_archiver")) return { rows: [{ mode: "on", failing: false, last_failed_wal: null, last_failed_time: null, ...archiver }] };
      if (text.includes("pg_ls_waldir")) {
        if (wal instanceof Error) throw wal;
        return { rows: [{ bytes: String(wal) }] };
      }
      return pool.query(text, values);
    }) as pg.ClientBase["query"],
  };
}
const keys = (problems: Array<{ key: string }>) => problems.map((p) => p.key);

describe("positive", () => {
  it("finds nothing wrong when every kind ran in time and archiving works", async () => {
    await allRan(1);
    expect(await backupProblems(standIn(), NOW, { walLimitBytes: GB })).toEqual([]);
  });

  it("tells of each kind missed, how long ago it last succeeded, and why its last run failed", async () => {
    await allRan(1);
    await run("pg_dump", true, ago(MISSED_HOURS + 1));
    await pool.query("DELETE FROM meta.backup_run WHERE kind = 'pg_dump' AND finished_at > $1", [ago(2)]);
    await run("pg_dump", false, ago(3), "exit 1: connection refused");
    const problems = await backupProblems(standIn(), NOW, { walLimitBytes: GB });
    expect(problems).toEqual([
      {
        key: "missed:pg_dump",
        text: `No successful run of the database's nightly dump in ${MISSED_HOURS} hours. It last succeeded ${MISSED_HOURS + 1} hours ago, at ${ago(MISSED_HOURS + 1).toISOString()}. Its last run failed at ${ago(3).toISOString()}: exit 1: connection refused`,
      },
    ]);
  });

  it("tells of archiving off, failing, and a write-ahead log too large", async () => {
    await allRan(1);
    expect(keys(await backupProblems(standIn({ mode: "off" }), NOW, { walLimitBytes: GB }))).toEqual(["archiving:off"]);
    const failing = await backupProblems(standIn({ failing: true, last_failed_wal: "000000010000000000000042", last_failed_time: ago(0.1) }, 3 * GB), NOW, { walLimitBytes: 2 * GB });
    expect(keys(failing)).toEqual(["archiving:failing", "wal:large"]);
    expect(failing[0]!.text).toContain("000000010000000000000042 couldn't be archived");
    expect(failing[1]!.text).toBe("The write-ahead log is 3.0 GB, over 2.0 GB: Postgres stops when its disk fills.");
  });

  it("emails a problem when it starts, again a day later while it lasts, and when it has been over for an hour", async () => {
    const sent: Array<{ subject: string; text: string }> = [];
    let now = NOW;
    const watch = watchBackups({ pool: liveStandIn() as pg.Pool, walLimitBytes: GB, send: async (subject, text) => void sent.push({ subject, text }), log: () => {}, now: () => now });
    await allRan(1);
    expect(await watch.check()).toMatchObject({ problems: [], told: false });
    archiverNow.mode = "off";
    expect((await watch.check()).told).toBe(true);
    expect(sent.at(-1)!.subject).toBe("1 problem with backups");
    expect(sent.at(-1)!.text).toMatch(/^- Archiving is off/);
    // Still there, and the backups keep running: nothing more until a day has passed.
    now = new Date(NOW.getTime() + REMIND_EVERY_MS - 1);
    await allRanAt(now);
    expect((await watch.check()).told).toBe(false);
    now = new Date(NOW.getTime() + REMIND_EVERY_MS);
    expect((await watch.check()).told).toBe(true);
    expect(sent.at(-1)!.subject).toBe("backups still need a look");
    delete archiverNow.mode;
    expect((await watch.check()).told).toBe(false);
    now = new Date(now.getTime() + RESOLVED_AFTER_MS - 1);
    expect((await watch.check()).told).toBe(false);
    now = new Date(now.getTime() + 1);
    expect((await watch.check()).told).toBe(true);
    expect(sent.at(-1)).toEqual({ subject: "backups are working again", text: "Everything told before is resolved: every backup has run in time and archiving works." });
    expect((await watch.check()).told).toBe(false);
    expect(sent).toHaveLength(3);
  });

  it("tells a new problem at once while an older one is still open, and says nothing as one of two ends", async () => {
    const sent: string[] = [];
    let now = NOW;
    const watch = watchBackups({ pool: liveStandIn() as pg.Pool, walLimitBytes: GB, send: async (subject) => void sent.push(subject), log: () => {}, now: () => now });
    await allRan(1);
    archiverNow.mode = "off";
    await watch.check();
    now = new Date(NOW.getTime() + HOUR);
    await pool.query("UPDATE meta.backup_run SET started_at = $1, finished_at = $1 WHERE kind = 'pg_dump'", [ago(MISSED_HOURS)]);
    expect((await watch.check()).told).toBe(true);
    expect(sent).toEqual(["1 problem with backups", "2 problems with backups"]);
    await run("pg_dump", true, now);
    expect((await watch.check()).told).toBe(false);
    expect(sent).toHaveLength(2);
  });

  it("tells archiving that fails on and off once, not at every return, and a day later if it goes on", async () => {
    const sent: string[] = [];
    let now = NOW;
    const watch = watchBackups({ pool: liveStandIn() as pg.Pool, walLimitBytes: GB, send: async (subject) => void sent.push(subject), log: () => {}, now: () => now });
    await allRan(1);
    const failing = { failing: true, last_failed_wal: "000000010000000000000007", last_failed_time: NOW };
    for (let look = 0; look < 8; look++) {
      if (look % 2 === 0) Object.assign(archiverNow, failing);
      else for (const key of Object.keys(failing)) delete archiverNow[key as keyof Archiver];
      await watch.check();
      now = new Date(now.getTime() + 15 * 60 * 1000);
    }
    expect(sent).toEqual(["1 problem with backups"]);
    await allRanAt(new Date(NOW.getTime() + REMIND_EVERY_MS));
    now = new Date(NOW.getTime() + REMIND_EVERY_MS);
    Object.assign(archiverNow, failing);
    await watch.check();
    expect(sent).toEqual(["1 problem with backups", "backups still need a look"]);
  });
});

describe("negative", () => {
  it("tells of every kind when no backup has run at all, and of a write-ahead log it can't read", async () => {
    const problems = await backupProblems(standIn({}, new Error("permission denied for function pg_ls_waldir")), NOW, { walLimitBytes: GB });
    expect(keys(problems)).toEqual(["wal:unreadable", "missed:pgbackrest", "missed:pg_dump", "missed:files", "missed:files_check", "missed:prune"]);
    expect(problems[1]!.text).toBe(`No successful run of the database's backup (pgBackRest) in ${MISSED_HOURS} hours. No backup has run yet.`);
    expect(problems[0]!.text).toBe("The write-ahead log's size can't be read: permission denied for function pg_ls_waldir");
  });

  it("tries the email again at the next look when sending fails, and doesn't count it as told", async () => {
    let fail = true;
    const sent: string[] = [];
    const logged: string[] = [];
    const watch = watchBackups({
      pool: liveStandIn() as pg.Pool,
      walLimitBytes: GB,
      send: async (subject) => {
        if (fail) throw new Error("Postmark is down");
        sent.push(subject);
      },
      log: (message) => void logged.push(message),
      now: () => NOW,
    });
    expect(await watch.check()).toMatchObject({ told: false });
    expect(logged).toContain("server: backups: emailing the operator failed");
    fail = false;
    expect(await watch.check()).toMatchObject({ told: true });
    expect(sent).toEqual(["5 problems with backups"]);
  });

  it("refuses a run of a kind it doesn't know, a detail too long, and an end before its start", async () => {
    await expect(run("everything", true, NOW)).rejects.toThrow(/check constraint/);
    await expect(run("files", true, NOW, "x".repeat(4001))).rejects.toThrow(/check constraint/);
    await expect(pool.query("INSERT INTO meta.backup_run (kind, ok, started_at, finished_at) VALUES ('files', true, $1, $2)", [NOW, ago(1)])).rejects.toThrow(/check constraint/);
  });
});

describe("edge cases", () => {
  it(`counts a run exactly ${MISSED_HOURS} hours old as in time, and the weekly check by its own ${CHECK_MISSED_HOURS} hours`, async () => {
    await allRan(MISSED_HOURS);
    expect(await backupProblems(standIn(), NOW, { walLimitBytes: GB })).toEqual([]);
    await pool.query("DELETE FROM meta.backup_run");
    await allRan(MISSED_HOURS + 0.001);
    expect(keys(await backupProblems(standIn(), NOW, { walLimitBytes: GB }))).toEqual(["missed:pgbackrest", "missed:pg_dump", "missed:files", "missed:prune"]);
    await pool.query("DELETE FROM meta.backup_run");
    await allRan(1);
    await pool.query("UPDATE meta.backup_run SET finished_at = $1, started_at = $1 WHERE kind = 'files_check'", [ago(CHECK_MISSED_HOURS + 1)]);
    expect(keys(await backupProblems(standIn(), NOW, { walLimitBytes: GB }))).toEqual(["missed:files_check"]);
  });

  it("takes a full backup or a differential for the database, and ignores a failure older than the last success", async () => {
    await allRan(1);
    await pool.query("DELETE FROM meta.backup_run WHERE kind = 'pgbackrest_diff'");
    await run("pgbackrest_full", true, ago(2));
    await run("pgbackrest_diff", false, ago(50), "old failure");
    expect(await backupProblems(standIn(), NOW, { walLimitBytes: GB })).toEqual([]);
    await pool.query("UPDATE meta.backup_run SET finished_at = $1, started_at = $1 WHERE kind = 'pgbackrest_full'", [ago(40)]);
    const [problem] = await backupProblems(standIn(), NOW, { walLimitBytes: GB });
    expect(problem!.key).toBe("missed:pgbackrest");
    expect(problem!.text).not.toContain("old failure");
    // A failure after the last success is told.
    await run("pgbackrest_diff", false, ago(30), "new failure");
    expect((await backupProblems(standIn(), NOW, { walLimitBytes: GB }))[0]!.text).toContain("Its last run failed at");
  });

  it("gives each kind its whole window from when backups began, before it has ever succeeded", async () => {
    // Set up an hour ago: the first full backup and the attachments ran; the nightly ones haven't yet.
    await run("pgbackrest_full", true, ago(1));
    await run("files", true, ago(0.5));
    expect(await backupProblems(standIn(), NOW, { walLimitBytes: GB })).toEqual([]);
    const later = new Date(ago(1).getTime() + (MISSED_HOURS + 1) * HOUR);
    await run("pgbackrest_diff", true, later);
    await run("files", true, later);
    const problems = await backupProblems(standIn(), later, { walLimitBytes: GB });
    expect(keys(problems)).toEqual(["missed:pg_dump", "missed:prune"]);
    expect(problems[0]!.text).toBe(`No successful run of the database's nightly dump in ${MISSED_HOURS} hours. It hasn't succeeded since backups began, at ${ago(1).toISOString()}.`);
  });

  it("looks once at a time however often it's asked, keeps one timer, and stops it", async () => {
    let looks = 0;
    const watch = watchBackups({ pool: liveStandIn(() => looks++) as pg.Pool, walLimitBytes: GB, send: async () => {}, log: () => {}, now: () => NOW });
    await Promise.all([watch.check(), watch.check(), watch.check()]);
    expect(looks).toBe(1);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      watch.start();
      watch.start();
      expect(vi.getTimerCount()).toBe(1);
      await watch.stop();
      await watch.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits, when stopped, for a look in progress to finish", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const watch = watchBackups({
      pool: liveStandIn(() => gate) as pg.Pool,
      walLimitBytes: GB,
      send: async () => {},
      log: () => {},
      now: () => NOW,
    });
    const looking = watch.check();
    let stopped = false;
    const stopping = watch.stop().then(() => void (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    await looking;
  });

  it(`deletes runs past ${BACKUP_RUN_KEEP_DAYS} days and keeps the rest`, async () => {
    await run("files", true, ago(BACKUP_RUN_KEEP_DAYS * 24 + 1));
    await run("files", true, ago(BACKUP_RUN_KEEP_DAYS * 24 - 1));
    expect(await pruneBackupRuns(pool, NOW)).toBe(1);
    expect(await pruneBackupRuns(pool, NOW)).toBe(0);
    expect((await pool.query("SELECT count(*)::int AS n FROM meta.backup_run")).rows[0].n).toBe(1);
  });
});

/** A stand-in whose archiver is `archiverNow`, read at each look; `onLook` counts looks, or holds one up. */
function liveStandIn(onLook: () => unknown = () => {}): Pick<pg.ClientBase, "query"> {
  return {
    query: (async (text: string, values?: unknown[]) => {
      if (text.includes("pg_stat_archiver")) {
        await onLook();
        return { rows: [{ mode: "on", failing: false, last_failed_wal: null, last_failed_time: null, ...archiverNow }] };
      }
      if (text.includes("pg_ls_waldir")) return { rows: [{ bytes: "1024" }] };
      return pool.query(text, values);
    }) as pg.ClientBase["query"],
  };
}

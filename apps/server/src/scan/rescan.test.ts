import { testDatabase } from "@workspace/db/testing";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DiskFiles } from "../attachments/files.ts";
import { ensureWorkspace } from "../invites.ts";
import { clamd, ScanError, type Scanner } from "./clamd.ts";
import { eicar, EICAR_SIGNATURE, fakeClamd, type FakeClamd } from "./fake-clamd.ts";
import { markAllDue, RESCAN_AT, rescan, startRescan } from "./rescan.ts";

/**
 * The nightly rescan (M7 PR 6c): which files are due and in what order, what a new verdict changes, its budget, one
 * server at a time, files gone from disk or from pages, and `admin rescan`'s marking after a restore.
 */

const db = await testDatabase();
const pool = db.pool;
let root: string;
let files: DiskFiles;
let clam: FakeClamd;
let scanner: Scanner;
const WS = "w_rescan";
const GONE = "w_rescan_deleted";
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-17T01:15:00Z");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-rescan-"));
  files = new DiskFiles(root);
  clam = await fakeClamd();
  scanner = clamd({ host: clam.host, port: clam.port, connectMs: 500, timeoutMs: 1000 });
  await ensureWorkspace(pool, WS, "Rescan");
  await ensureWorkspace(pool, GONE, "Deleted");
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ('p_rescan', $1, 'p', 'a'), ('p_rescan_gone', $2, 'p', 'a')", [WS, GONE]);
});
afterAll(async () => {
  await clam.close();
  await db.drop();
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  await pool.query("DELETE FROM app.attachment WHERE workspace_id IN ($1, $2)", [WS, GONE]);
  await pool.query("DELETE FROM app.file_scan WHERE workspace_id IN ($1, $2)", [WS, GONE]);
  await pool.query("UPDATE app.workspace SET deleted_at = NULL WHERE id = $1", [GONE]);
  clam.behaviour = { kind: "answer" };
  clam.decide = (f) => (f.equals(eicar()) ? EICAR_SIGNATURE : null);
});

let n = 0;
/** Stores bytes as an attachment on a page of `workspace`, and returns its hash. */
async function stored(bytes: Buffer, workspace = WS, page = "p_rescan"): Promise<string> {
  const received = await files.receive(Readable.from([bytes]), 1024 * 1024);
  await files.keep(received, workspace);
  await pool.query(
    "INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name, created_by) VALUES ($1, $2, $3, $4, $5, 'application/octet-stream', 'f', NULL)",
    [`a_rescan${String(++n).padStart(14, "0")}`, workspace, page, received.hash, bytes.length],
  );
  return received.hash;
}
const verdict = (hash: string, kind: "clean" | "infected", at: number, signature: string | null = kind === "infected" ? "Old.Sig" : null) =>
  pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, scanned_at) VALUES ($1, $2, $3, $4, $5)", [WS, hash, kind, signature, new Date(at)]);
const verdicts = async () =>
  new Map((await pool.query<{ content_hash: string; verdict: string; signature: string | null; scanned_at: Date }>("SELECT * FROM app.file_scan WHERE workspace_id = $1", [WS])).rows.map((r) => [r.content_hash, r]));
const bytes = (text: string) => Buffer.from(`rescan ${text}`);
function logger() {
  const lines: string[] = [];
  return { lines, log: { info: (m: string) => lines.push(`info ${m}`), warn: (m: string) => lines.push(`warn ${m}`), error: (m: string) => lines.push(`error ${m}`) } };
}

describe("positive", () => {
  it("scans files never scanned and files scanned over a week ago, and leaves recent verdicts", async () => {
    const never = await stored(bytes("never"));
    const old = await stored(bytes("old"));
    const recent = await stored(bytes("recent"));
    await verdict(old, "clean", NOW - 8 * DAY);
    await verdict(recent, "clean", NOW - 2 * DAY);
    const before = clam.files.length;
    const { log, lines } = logger();
    const done = await rescan(pool, files, scanner, { log, now: () => NOW });
    expect(done).toEqual({ scanned: 2, infected: 0, cleared: 0, left: 0, missing: 0, failed: 0 });
    expect(clam.files.slice(before).map((f) => f.toString())).toEqual(["rescan never", "rescan old"]);
    const after = await verdicts();
    expect(after.get(never)?.scanned_at.getTime()).toBe(NOW);
    expect(after.get(old)?.scanned_at.getTime()).toBe(NOW);
    expect(after.get(recent)?.scanned_at.getTime()).toBe(NOW - 2 * DAY);
    expect(after.get(never)?.verdict).toBe("clean");
    expect(lines.at(-1)).toBe("info malware rescan: scanned 2 files, 0 infected, 0 cleared, 0 missing, 0 couldn't be checked; 0 still due");
  });

  it("marks a stored file found infected now, and clears one whose signature no longer matches", async () => {
    const bad = await stored(eicar());
    const cleared = await stored(bytes("false positive"));
    await verdict(cleared, "infected", NOW - 8 * DAY, "Withdrawn.Sig");
    const { log, lines } = logger();
    expect(await rescan(pool, files, scanner, { log, now: () => NOW })).toMatchObject({ scanned: 2, infected: 1, cleared: 1 });
    const after = await verdicts();
    expect(after.get(bad)).toMatchObject({ verdict: "infected", signature: EICAR_SIGNATURE });
    expect(after.get(cleared)).toMatchObject({ verdict: "clean", signature: null });
    expect(lines).toContain(`warn malware rescan: a stored file holds malware (${EICAR_SIGNATURE}); it can no longer be downloaded (workspace ${WS}, file ${bad})`);
    expect(lines.some((l) => l.includes("now clean") && l.includes(cleared))).toBe(true);
  });

  it("marks every verdict due for `admin rescan`, so the next run rescans them all", async () => {
    const a = await stored(bytes("a"));
    const b = await stored(bytes("b"));
    await verdict(a, "clean", NOW - DAY);
    await verdict(b, "clean", NOW - DAY);
    expect(await markAllDue(pool)).toBeGreaterThanOrEqual(2);
    expect(await rescan(pool, files, scanner, { log: logger().log, now: () => NOW })).toMatchObject({ scanned: 2 });
  });

  it("runs daily at its hour until stopped", async () => {
    const waits: number[] = [];
    const runs: Array<() => void> = [];
    let cancelled = 0;
    const stop = startRescan(pool, files, scanner, {
      log: logger().log,
      timer: (ms, run) => {
        waits.push(ms);
        runs.push(run);
        return () => cancelled++;
      },
    });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(0);
    expect(waits[0]).toBeLessThanOrEqual(DAY);
    await stored(bytes("timed"));
    runs[0]!();
    await expect.poll(() => waits.length).toBe(2);
    expect((await verdicts()).size).toBe(1);
    await stop();
    expect(cancelled).toBe(1);
    // A timer that fires after the stop starts nothing.
    await stored(bytes("after stop"));
    const before = clam.files.length;
    runs[1]!();
    await new Promise((r) => setTimeout(r, 50));
    expect(waits).toHaveLength(2);
    expect(clam.files.length).toBe(before);
    expect(RESCAN_AT).toEqual({ hour: 1, minute: 15 });
  });
});

describe("negative", () => {
  it("stops at the first file the scanner can't check, logs it, and leaves the rest due", async () => {
    await stored(bytes("one"));
    await stored(bytes("two"));
    const gone = await fakeClamd();
    const down = clamd({ host: gone.host, port: gone.port, connectMs: 300, timeoutMs: 300 });
    await gone.close();
    const { log, lines } = logger();
    expect(await rescan(pool, files, down, { log, now: () => NOW })).toEqual({ scanned: 0, infected: 0, cleared: 0, left: 2, missing: 0, failed: 0 });
    expect(lines).toContain("error malware rescan: the scanner stopped answering; the rest waits for tomorrow");
    expect((await verdicts()).size).toBe(0);
  });

  it("does nothing while another server rescans", async () => {
    await stored(bytes("locked"));
    const other = await pool.connect();
    try {
      await other.query("SELECT pg_advisory_lock(hashtext('flat-workspace.rescan'))");
      expect(await rescan(pool, files, scanner, { log: logger().log, now: () => NOW })).toBeNull();
      await other.query("SELECT pg_advisory_unlock(hashtext('flat-workspace.rescan'))");
    } finally {
      other.release();
    }
    expect((await verdicts()).size).toBe(0);
    // And the lock is let go after a run, for tomorrow's.
    expect(await rescan(pool, files, scanner, { log: logger().log, now: () => NOW })).toMatchObject({ scanned: 1 });
    expect(await rescan(pool, files, scanner, { log: logger().log, now: () => NOW })).toMatchObject({ scanned: 0 });
  });

  it("logs a failed run and keeps the schedule", async () => {
    const runs: Array<() => void> = [];
    const { log, lines } = logger();
    const broken = { query: () => Promise.reject(new Error("database down")), connect: () => Promise.reject(new Error("database down")) } as never;
    const stop = startRescan(broken, files, scanner, { log, timer: (_ms, run) => (runs.push(run), () => {}) });
    runs[0]!();
    await expect.poll(() => runs.length).toBe(2);
    expect(lines).toContain("error malware rescan: failed");
    await stop();
  });

  it("logs when another server is rescanning", async () => {
    const runs: Array<() => void> = [];
    const { log, lines } = logger();
    const other = await pool.connect();
    await other.query("SELECT pg_advisory_lock(hashtext('flat-workspace.rescan'))");
    try {
      const stop = startRescan(pool, files, scanner, { log, timer: (_ms, run) => (runs.push(run), () => {}) });
      runs[0]!();
      await expect.poll(() => runs.length).toBe(2);
      expect(lines).toContain("info malware rescan: another server is rescanning");
      await stop();
    } finally {
      await other.query("SELECT pg_advisory_unlock(hashtext('flat-workspace.rescan'))");
      other.release();
    }
  });
});

describe("negative, a verdict that can't be recorded", () => {
  it("rolls back and fails the run, recording nothing", async () => {
    const hash = await stored(bytes("bad verdict"));
    const odd: Scanner = { ...scanner, scan: async (file) => (file.resume(), { kind: "infected", signature: "has a space" }) };
    await expect(rescan(pool, files, odd, { log: logger().log, now: () => NOW })).rejects.toThrow();
    expect((await verdicts()).has(hash)).toBe(false);
    // The lock was let go.
    expect(await rescan(pool, files, scanner, { log: logger().log, now: () => NOW })).toMatchObject({ scanned: 1 });
  });
});

describe("negative, one file clamd can't check", () => {
  it("counts it, logs it and goes on while clamd still answers, so one file can't hold up the rest", async () => {
    const slow = await stored(bytes("too slow"));
    const fine = await stored(bytes("fine"));
    const picky: Scanner = {
      ...scanner,
      scan: async (file) => {
        const parts: Buffer[] = [];
        for await (const p of file) parts.push(p as Buffer);
        if (Buffer.concat(parts).toString() === "rescan too slow") throw new ScanError("clamd didn't answer within 120000 ms");
        return { kind: "clean" };
      },
    };
    const { log, lines } = logger();
    expect(await rescan(pool, files, picky, { log, now: () => NOW })).toEqual({ scanned: 1, infected: 0, cleared: 0, left: 0, missing: 0, failed: 1 });
    expect(lines.some((l) => l.startsWith("warn malware rescan: a file couldn't be checked") && l.includes(slow))).toBe(true);
    const after = await verdicts();
    expect(after.has(slow)).toBe(false);
    expect(after.get(fine)?.verdict).toBe("clean");
  });

  it("stops between files when asked, leaving the rest due", async () => {
    await stored(bytes("s1"));
    await stored(bytes("s2"));
    await stored(bytes("s3"));
    let asked = 0;
    const done = await rescan(pool, files, scanner, { log: logger().log, now: () => NOW, stopping: () => ++asked > 2 });
    expect(done).toMatchObject({ scanned: 1, left: 2 });
  });

  it("waits, on stop, for a run in progress to finish its file", async () => {
    await stored(bytes("held"));
    let release: () => void = () => {};
    let started: () => void = () => {};
    const began = new Promise<void>((r) => (started = r));
    const held: Scanner = {
      ...scanner,
      scan: async (file) => {
        file.resume();
        started();
        await new Promise<void>((r) => (release = r));
        return { kind: "clean" };
      },
    };
    const runs: Array<() => void> = [];
    const stop = startRescan(pool, files, held, { log: logger().log, timer: (_ms, run) => (runs.push(run), () => {}) });
    runs[0]!();
    await began;
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 30));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
  });
});

describe("edge cases", () => {
  it("counts files missing from disk without stopping, and checks each only once a run", async () => {
    const hash = createHash("sha256").update("not on disk").digest("hex");
    await pool.query(
      "INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ('a_rescanmissing0000000', $1, 'p_rescan', $2, 1, 'application/octet-stream', 'gone')",
      [WS, hash],
    );
    await stored(bytes("present"));
    expect(await rescan(pool, files, scanner, { log: logger().log, now: () => NOW, batch: 1 })).toEqual({ scanned: 1, infected: 0, cleared: 0, left: 0, missing: 1, failed: 0 });
  });

  it("skips deleted workspaces, and scans a file named by several attachments once", async () => {
    await stored(bytes("deleted ws"), GONE, "p_rescan_gone");
    await pool.query("UPDATE app.workspace SET deleted_at = now() WHERE id = $1", [GONE]);
    const twice = bytes("named twice");
    await stored(twice);
    await stored(twice);
    const before = clam.files.length;
    expect(await rescan(pool, files, scanner, { log: logger().log, now: () => NOW })).toMatchObject({ scanned: 1, left: 0 });
    expect(clam.files.length).toBe(before + 1);
  });

  it("takes never-scanned files first, then the oldest, and stops at its budget with the rest left due", async () => {
    const oldest = await stored(bytes("oldest"));
    const older = await stored(bytes("older"));
    const never = await stored(bytes("never first"));
    await verdict(oldest, "clean", NOW - 30 * DAY);
    await verdict(older, "clean", NOW - 10 * DAY);
    let t = NOW;
    // Each look at the clock moves it on a minute, three looks a file: a budget of six minutes reaches two files.
    const now = () => (t += 60_000) - 60_000;
    const before = clam.files.length;
    const done = await rescan(pool, files, scanner, { log: logger().log, now, budgetMs: 6 * 60_000, batch: 1 });
    expect(done).toMatchObject({ scanned: 2, left: 1 });
    expect(clam.files.slice(before).map((f) => f.toString())).toEqual(["rescan never first", "rescan oldest"]);
    expect((await verdicts()).get(older)?.scanned_at.getTime()).toBe(NOW - 10 * DAY);
    expect((await verdicts()).get(never)?.verdict).toBe("clean");
  });

  it("records nothing for a file whose last attachment went while it was being scanned", async () => {
    const hash = await stored(bytes("removed meanwhile"));
    clam.decide = (f) => {
      if (f.toString() === "rescan removed meanwhile") void pool.query("DELETE FROM app.attachment WHERE content_hash = $1", [hash]);
      return null;
    };
    // The delete races the answer: wait for it inside the scan by asking clamd to answer late.
    const slow: Scanner = {
      ...scanner,
      scan: async (file) => {
        const v = await scanner.scan(file);
        await expect.poll(async () => (await pool.query("SELECT 1 FROM app.attachment WHERE content_hash = $1", [hash])).rowCount).toBe(0);
        return v;
      },
    };
    expect(await rescan(pool, files, slow, { log: logger().log, now: () => NOW })).toMatchObject({ scanned: 0 });
    expect((await verdicts()).has(hash)).toBe(false);
  });

  it("does nothing, and says so, with nothing stored", async () => {
    const { log, lines } = logger();
    expect(await rescan(pool, files, scanner, { log, now: () => NOW })).toEqual({ scanned: 0, infected: 0, cleared: 0, left: 0, missing: 0, failed: 0 });
    expect(lines).toEqual(["info malware rescan: scanned 0 files, 0 infected, 0 cleared, 0 missing, 0 couldn't be checked; 0 still due"]);
  });

  it("scans with no engine named when clamd won't say its version", async () => {
    const hash = await stored(bytes("no version"));
    const mute: Scanner = { ...scanner, version: () => Promise.reject(new Error("no")) };
    await rescan(pool, files, mute, { log: logger().log, now: () => NOW });
    expect((await pool.query("SELECT engine FROM app.file_scan WHERE content_hash = $1", [hash])).rows[0]).toEqual({ engine: null });
  });
});

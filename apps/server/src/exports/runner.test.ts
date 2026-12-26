import { testDatabase } from "@workspace/db/testing";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DiskFiles } from "../attachments/files.ts";
import { ExportFiles, NO_ROOM, SPARE_BYTES, type FreeBytes } from "./files.ts";
import { inlineBuild, type BuildHost } from "./host.ts";
import { downloadable, EXPORTS_A_DAY, exportsLeft, loadExport, MAX_ASKS_A_DAY, MAX_ATTEMPTS, MAX_RUNNING, newExportId, requestExport, type ExportJob } from "./jobs.ts";
import { discardExport, ExportRunner, EXPIRED, NO_LONGER_YOURS, REPLACED, SERVER_PROBLEM, sweepExports, type ExportRunnerDeps } from "./runner.ts";
import { docOf, paragraph, TestWorkspace, unzipped } from "./testing.ts";

/** Running, stopping, restarting and deleting exports (docs/design/workspace-export.md; decision 0120). */
vi.setConfig({ testTimeout: 30_000 });

const db = await testDatabase();
const pool = db.pool;
let root: string;
let files: DiskFiles;
let n = 0;
const runners: ExportRunner[] = [];
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-export-runner-"));
  files = new DiskFiles(root);
});
afterAll(async () => {
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

// A runner still looking for work would take the next test's job, and a job left waiting would be the next test's runner's.
afterEach(async () => {
  await Promise.all(runners.splice(0).map((r) => r.stop()));
  await pool.query("UPDATE app.export_job SET state = 'cancelled', finished_at = now() WHERE state IN ('queued', 'running')");
});

const store = (free?: FreeBytes) => new ExportFiles(join(root, `exports-${++n}`), free);
function runnerWith(exports: ExportFiles, more: Partial<ExportRunnerDeps> = {}): ExportRunner {
  const runner = new ExportRunner({ pool, exports, files, scanned: false, host: inlineBuild, renewMs: 20, ...more });
  runners.push(runner);
  return runner;
}
async function workspace() {
  const ws = await TestWorkspace.create(pool, root);
  const ann = await ws.person("Ann", "owner");
  await ws.page("Home", { doc: docOf(paragraph("b1", "home text")) });
  return { ws, ann, ask: (role: "owner" | "admin" | "member" = "owner", userId = ann) => requestExport(pool, { userId, workspaceId: ws.id, role }) };
}
const state = async (job: ExportJob) => {
  const j = (await loadExport(pool, job.id))!;
  return { state: j.state, problem: j.problem };
};
const exists = (path: string) => stat(path).then(() => true, () => false);
/** A host that waits to be let go, or to be stopped; `started` resolves once it has a job. */
function gate(): { host: BuildHost; started: Promise<void>; open: () => void } {
  let begun = () => {};
  let open = () => {};
  const started = new Promise<void>((r) => (begun = r));
  const opened = new Promise<void>((r) => (open = r));
  return {
    started,
    open: () => open(),
    host: async (job, options) => {
      begun();
      await Promise.race([opened, new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason as Error)))]);
      return inlineBuild(job, options);
    },
  };
}

describe("positive", () => {
  it("makes an export that can be downloaded for a day, and keeps only its ZIP", async () => {
    const { ann, ask } = await workspace();
    const exports = store();
    const job = await ask();
    const runner = runnerWith(exports);
    await runner.kick();
    await runner.idle();
    const ready = await downloadable(pool, job.id, ann);
    expect(ready.workspaceName).toBe("Acme");
    expect(ready.expiresAt!.getTime() - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    expect(ready.expiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(24 * 3_600_000);
    const path = exports.zip(job.id, ready.token!);
    expect((await stat(path)).size).toBe(ready.bytes);
    expect(await readdir(join(exports.root, job.id))).toEqual([`${ready.token}.zip`]);
    expect([...(await unzipped(path)).keys()].some((p) => p.endsWith("workspace.yaml"))).toBe(true);
    expect([ready.done, ready.total]).toEqual([1, 1]);
  });

  it("deletes a person's older export of a workspace once a newer one is ready", async () => {
    const { ask } = await workspace();
    const exports = store();
    const runner = runnerWith(exports);
    const first = await ask();
    await runner.kick();
    await runner.idle();
    const second = await ask();
    await runner.kick();
    await runner.idle();
    expect(await state(first)).toEqual({ state: "deleted", problem: REPLACED });
    expect((await state(second)).state).toBe("ready");
    expect(await readdir(exports.root)).toEqual([second.id]);
  });

  it("starts a job over when the server running it went away, and at once when it closed in order", async () => {
    const { ask } = await workspace();
    const exports = store();
    const job = await ask();
    const held = gate();
    const closing = runnerWith(exports, { host: held.host });
    await closing.kick();
    await held.started;
    await closing.stop();
    expect((await loadExport(pool, job.id))!).toMatchObject({ state: "queued", attempts: 0 });
    // A server that died leaves its lease to lapse.
    await exports.work(job.id, "c".repeat(32));
    await pool.query("UPDATE app.export_job SET state = 'running', token = $2, lease_until = now() - interval '1 second', attempts = 1 WHERE id = $1", [job.id, "c".repeat(32)]);
    const next = runnerWith(exports);
    await next.kick();
    await next.idle();
    expect((await loadExport(pool, job.id))!).toMatchObject({ state: "ready", attempts: 2 });
    expect(await readdir(join(exports.root, job.id))).toEqual([`${(await loadExport(pool, job.id))!.token}.zip`]);
  });
});

describe("negative", () => {
  it("fails, with words for the person, when there is no room, and with others when the server is at fault", async () => {
    const { ask } = await workspace();
    const full = await ask();
    const small = runnerWith(store(async () => 1000));
    await small.kick();
    await small.idle();
    expect(await state(full)).toEqual({ state: "failed", problem: NO_ROOM });
    const broken = await ask();
    const log = vi.fn();
    const exports = store();
    const failing = runnerWith(exports, { log, host: async () => { throw new Error("secret detail"); } });
    await failing.kick();
    await failing.idle();
    expect(await state(broken)).toEqual({ state: "failed", problem: SERVER_PROBLEM });
    expect(log).toHaveBeenCalledWith(`exports: job ${broken.id} failed`, expect.objectContaining({ message: "secret detail" }));
    expect(await readdir(join(exports.root, broken.id))).toEqual([]);
  });

  it("gives up a job that keeps bringing servers down", async () => {
    const { ask } = await workspace();
    const job = await ask();
    await pool.query("UPDATE app.export_job SET attempts = $2 WHERE id = $1", [job.id, MAX_ATTEMPTS]);
    const host = vi.fn(inlineBuild);
    const runner = runnerWith(store(), { host, log: () => {} });
    await runner.kick();
    await runner.idle();
    expect(await state(job)).toEqual({ state: "failed", problem: SERVER_PROBLEM });
    expect(host).not.toHaveBeenCalled();
  });

  it("stops an export while it is made, and never offers it, when its person is removed or demoted", async () => {
    for (const change of ["removed_at = now()", "role = 'member'", "role = 'guest'"]) {
      const { ws, ann, ask } = await workspace();
      const job = await ask();
      const held = gate();
      const exports = store();
      const runner = runnerWith(exports, { host: held.host });
      await runner.kick();
      await held.started;
      await pool.query(`UPDATE app.workspace_member SET ${change} WHERE workspace_id = $1 AND user_id = $2`, [ws.id, ann]);
      await runner.idle();
      expect(await state(job), change).toEqual({ state: "cancelled", problem: NO_LONGER_YOURS });
      expect(await readdir(join(exports.root, job.id))).toEqual([]);
    }
  });

  it("isn't ready when its person lost their role after the last check but before the end", async () => {
    const { ws, ann, ask } = await workspace();
    const job = await ask();
    const exports = store();
    const runner = runnerWith(exports, {
      renewMs: 60_000,
      host: async (j, o) => {
        const built = await inlineBuild(j, o);
        await pool.query("UPDATE app.workspace_member SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", [ws.id, ann]);
        return built;
      },
    });
    await runner.kick();
    await runner.idle();
    expect(await state(job)).toEqual({ state: "cancelled", problem: NO_LONGER_YOURS });
    expect(await readdir(join(exports.root, job.id))).toEqual([]);
  });

  it("isn't downloadable by anyone else, past its day, or by someone who lost the role it was made with", async () => {
    const { ws, ann, ask } = await workspace();
    const zoe = await ws.person("Zoe", "owner");
    const job = await ask();
    const runner = runnerWith(store());
    await runner.kick();
    await runner.idle();
    const refused = (userId: string, id = job.id) => expect(downloadable(pool, id, userId)).rejects.toMatchObject({ status: 404, message: "export not found" });
    await downloadable(pool, job.id, ann);
    await refused(zoe);
    await refused(ann, "../etc/passwd");
    await refused(ann, newExportId());
    await pool.query("UPDATE app.workspace_member SET role = 'member' WHERE workspace_id = $1 AND user_id = $2", [ws.id, ann]);
    await refused(ann);
    await pool.query("UPDATE app.workspace_member SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2", [ws.id, ann]);
    await downloadable(pool, job.id, ann);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [ws.id, ann]);
    await refused(ann);
    await pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE workspace_id = $1 AND user_id = $2", [ws.id, ann]);
    await downloadable(pool, job.id, ann);
    await pool.query("UPDATE app.workspace SET deleted_at = now() WHERE id = $1", [ws.id]);
    await refused(ann);
    await pool.query("UPDATE app.workspace SET deleted_at = NULL WHERE id = $1", [ws.id]);
    await downloadable(pool, job.id, ann);
    await pool.query("UPDATE app.export_job SET expires_at = now() WHERE id = $1", [job.id]);
    await refused(ann);
  });
});

describe("edge cases", () => {
  it("runs MAX_RUNNING at once across servers, and starts the next as one ends", async () => {
    const jobs: ExportJob[] = [];
    for (let i = 0; i < MAX_RUNNING + 2; i++) jobs.push(await (await workspace()).ask());
    const exports = store();
    const held = gate();
    const servers = [runnerWith(exports, { host: held.host }), runnerWith(exports, { host: held.host })];
    await Promise.all(servers.map((s) => s.kick()));
    await held.started;
    const running = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.export_job WHERE state = 'running' AND id = ANY($1)", [jobs.map((j) => j.id)])).rows[0]!.n;
    expect(await running()).toBe(MAX_RUNNING);
    held.open();
    await vi.waitFor(async () => expect(await Promise.all(jobs.map(async (j) => (await state(j)).state))).toEqual(jobs.map(() => "ready")), { timeout: 20_000 });
  });

  it("allows one at a time each, even when asked for twice at once, and a few a day, failures aside", async () => {
    const { ann, ask } = await workspace();
    const both = await Promise.allSettled([ask(), ask()]);
    expect(both.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(both.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    const end = (to: string) => pool.query("UPDATE app.export_job SET state = $2, finished_at = now() WHERE created_by = $1 AND state = 'queued'", [ann, to]);
    await end("cancelled");
    expect(await exportsLeft(pool, ann)).toBe(EXPORTS_A_DAY - 1);
    await ask();
    await end("failed");
    expect(await exportsLeft(pool, ann)).toBe(EXPORTS_A_DAY - 1);
    for (let i = 1; i < EXPORTS_A_DAY; i++) {
      await ask();
      await end("deleted");
    }
    await expect(ask()).rejects.toMatchObject({ status: 429 });
    // Failures count toward the larger limit.
    await pool.query("UPDATE app.export_job SET state = 'failed' WHERE created_by = $1", [ann]);
    for (let i = EXPORTS_A_DAY + 1; i < MAX_ASKS_A_DAY; i++) {
      await ask();
      await end("failed");
    }
    await expect(ask()).rejects.toMatchObject({ status: 429 });
    await pool.query("UPDATE app.export_job SET created_at = now() - interval '25 hours' WHERE created_by = $1", [ann]);
    await ask();
  });

  it("cancels a running export at once here, and one on another server at its next renewal", async () => {
    const exports = store();
    for (const mine of [true, false]) {
      const { ask } = await workspace();
      const job = await ask();
      const held = gate();
      const runner = runnerWith(exports, { host: held.host, renewMs: mine ? 60_000 : 20 });
      await runner.kick();
      await held.started;
      expect(await discardExport(pool, exports, mine ? runner : null, (await loadExport(pool, job.id))!)).toBe(true);
      await runner.idle();
      expect(await state(job)).toEqual({ state: "cancelled", problem: "You cancelled this export." });
      expect(await readdir(join(exports.root, job.id))).toEqual([]);
      expect(await discardExport(pool, exports, runner, (await loadExport(pool, job.id))!)).toBe(false);
    }
  });

  it("doesn't take up again a job of its own whose lease lapsed while it was still being made", async () => {
    const { ask } = await workspace();
    const job = await ask();
    const held = gate();
    const exports = store();
    const runner = runnerWith(exports, { host: held.host, renewMs: 60_000 });
    await runner.kick();
    await held.started;
    const { token } = (await loadExport(pool, job.id))!;
    await pool.query("UPDATE app.export_job SET lease_until = now() - interval '1 second' WHERE id = $1", [job.id]);
    await runner.kick();
    expect(await loadExport(pool, job.id)).toMatchObject({ token, attempts: 1, state: "running" });
    held.open();
    await runner.idle();
    expect(await loadExport(pool, job.id)).toMatchObject({ token, attempts: 1, state: "ready" });
  });

  it("stops, saying why, when the disk runs low while an export is made", async () => {
    const { ask } = await workspace();
    const job = await ask();
    let free = 10 * SPARE_BYTES;
    const held = gate();
    const exports = store(async () => free);
    const runner = runnerWith(exports, { host: held.host });
    await runner.kick();
    await held.started;
    free = SPARE_BYTES / 2 - 1;
    await runner.idle();
    expect(await state(job)).toEqual({ state: "failed", problem: NO_ROOM });
    expect(await readdir(join(exports.root, job.id))).toEqual([]);
  });

  it("a server that lost its lease leaves the new one's work alone", async () => {
    const { ask } = await workspace();
    const job = await ask();
    const exports = store();
    const held = gate();
    const slow = runnerWith(exports, { host: held.host, renewMs: 60_000 });
    await slow.kick();
    await held.started;
    await pool.query("UPDATE app.export_job SET lease_until = now() - interval '1 second' WHERE id = $1", [job.id]);
    const next = runnerWith(exports);
    await next.kick();
    await next.idle();
    const ready = (await loadExport(pool, job.id))!;
    expect(ready.state).toBe("ready");
    held.open();
    await slow.idle();
    expect(await loadExport(pool, job.id)).toEqual(ready);
    expect(await readdir(join(exports.root, job.id))).toEqual([`${ready.token}.zip`]);
  });

  it("sweeps exports past their day, those no longer theirs, folders no job owns, and old records", async () => {
    const exports = store();
    const runner = runnerWith(exports);
    const made: Awaited<ReturnType<typeof workspace>>[] = [];
    const jobs: ExportJob[] = [];
    for (let i = 0; i < 4; i++) {
      made.push(await workspace());
      jobs.push(await made[i]!.ask());
    }
    await runner.kick();
    await runner.idle();
    const [old, removed, account, kept] = jobs as [ExportJob, ExportJob, ExportJob, ExportJob];
    await pool.query("UPDATE app.export_job SET expires_at = now() WHERE id = $1", [old.id]);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [removed.createdBy]);
    await pool.query("DELETE FROM app.export_job WHERE id = $1", [account.id]);
    const waiting = await made[1]!.ask();
    await sweepExports(pool, exports);
    expect(await state(old)).toEqual({ state: "deleted", problem: EXPIRED });
    expect(await state(removed)).toEqual({ state: "deleted", problem: NO_LONGER_YOURS });
    expect(await state(waiting)).toEqual({ state: "cancelled", problem: NO_LONGER_YOURS });
    expect((await state(kept)).state).toBe("ready");
    expect(await readdir(exports.root)).toEqual([kept.id]);
    await pool.query("UPDATE app.export_job SET finished_at = now() - interval '31 days' WHERE id = ANY($1)", [[old.id, kept.id]]);
    // Who had whose export made on the server is kept.
    const operators = newExportId();
    await pool.query("INSERT INTO app.export_job (id, workspace_id, created_by, scope, state, finished_at, operator) VALUES ($1, $2, $3, 'workspace', 'deleted', now() - interval '31 days', 'ops')", [operators, kept.workspaceId, kept.createdBy]);
    await sweepExports(pool, exports);
    expect(await loadExport(pool, old.id)).toBeNull();
    expect(await loadExport(pool, operators)).not.toBeNull();
    // A ready one is ended before its record is old enough to go.
    expect(await loadExport(pool, kept.id)).not.toBeNull();
    expect(await exists(join(exports.root, kept.id))).toBe(true);
  });

  it("looks for work when it starts, logs trouble doing so, and takes nothing once stopped", async () => {
    const { ask } = await workspace();
    const job = await ask();
    const runner = runnerWith(store());
    runner.start();
    await vi.waitFor(async () => expect((await state(job)).state).toBe("ready"), { timeout: 10_000 });
    await runner.stop();
    const later = await ask();
    await runner.kick();
    await runner.idle();
    expect((await state(later)).state).toBe("queued");
    const log = vi.fn();
    const dead = { connect: async () => { throw new Error("no database"); }, query: async () => { throw new Error("no database"); } } as never;
    const lost = new ExportRunner({ pool: dead, exports: store(), files, scanned: false, log });
    lost.start();
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
    await lost.stop();
  });
});

describe("positive, files that outlive their page (decision 0159)", () => {
  it("looks first for a picture copied out of a page that has gone, and puts it in the archive", async () => {
    const { ws, ask } = await workspace();
    const from = await ws.page("From");
    const id = await ws.file(from, "copied.png", "the picture's bytes");
    await ws.page("To", { doc: docOf(paragraph("t", "x"), { type: "image", attrs: { id: "i", attachmentId: id, url: null, alt: "x" } }) });
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    const exports = store();
    const job = await ask();
    const runner = runnerWith(exports);
    await runner.kick();
    await runner.idle();
    const { token } = (await loadExport(pool, job.id))!;
    const held = [...(await unzipped(exports.zip(job.id, token!))).values()].map((b) => Buffer.from(b).toString("latin1"));
    expect(held).toContain("the picture's bytes");
  });
});

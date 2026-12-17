import { column, PowerSyncDatabase, Schema, Table, type AbstractPowerSyncDatabase } from "@powersync/node";
import { databaseUrl, migrate, newPool } from "@workspace/db";
import { DEV_POWERSYNC_SECRET, issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyUpload } from "./upload/apply.ts";
import { setEmail } from "./upload/notifications.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * The notification stream (powersync/sync-config.yaml; M5 PR 2) against the real PowerSync service: a person's devices
 * get their own notifications and nobody else's, one read on a device is read on the others, and losing a page takes
 * its notifications. Every check that a row is absent first waits for one the same person should have.
 */

const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const WAIT_MS = 20_000;
const pool = newPool(databaseUrl(), 4);
const run = randomBytes(4).toString("hex");
const id = (name: string) => `${name}_${run}`;
const COLUMNS = ["workspace_id", "page_id", "kind", "thread_id", "block_id", "actor_id", "excerpt", "created_at", "read_at"];
const schema = new Schema({ notification: new Table(Object.fromEntries(COLUMNS.map((c) => [c, column.text]))), notification_setting: new Table({ workspace_id: column.text, email: column.integer, slack: column.integer }), workspace: new Table({ name: column.text, slack_team: column.text }) });

const clients: Array<{ db: PowerSyncDatabase; dir: string }> = [];
async function device(userId: string): Promise<AbstractPowerSyncDatabase> {
  const dir = mkdtempSync(join(tmpdir(), "fw-powersync-notifications-"));
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: `${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } } });
  clients.push({ db, dir });
  await db.init();
  await db.connect(
    { fetchCredentials: async () => ({ endpoint: SERVICE, token: issueToken({ sub: userId, name: userId }, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }) }), uploadData: async () => {} },
    { retryDelayMs: 200 },
  );
  return db;
}
type Note = { id: string; page_id: string; kind: string; excerpt: string; read_at: string | null } & Record<string, string | null>;
async function until(db: AbstractPowerSyncDatabase, ready: (rows: Note[]) => boolean): Promise<Note[]> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const rows = await db.getAll<Note>("SELECT * FROM notification ORDER BY created_at, id");
    if (ready(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`timed out: last saw ${JSON.stringify(rows)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const on = (page: string) => (rows: Note[]) => rows.some((r) => r.page_id === page);

async function account(name: string): Promise<string> {
  const user = id(name);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  return user;
}
let opCount = 0;
type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> };
async function upload(actor: string, ...ops: RawOp[]): Promise<void> {
  const parsed = parseUpload({
    installId: `psn_${run}`,
    ops: ops.map((o) => ({ op: o.op, table: o.table, id: o.id, ...(o.data === undefined ? {} : { data: o.data }), metadata: JSON.stringify({ opId: `psn_${run}_${++opCount}`, createdAt: Date.now() }) })),
  });
  expect((await applyUpload(pool, actor, parsed)).results.map((r) => r.status)).toEqual(ops.map(() => "applied"));
}
const W = id("w");
let ola: string, max: string, gus: string;
/** A page of Ola's, shared with Gus, with a comment by Ola that mentions people. */
async function pageMentioning(name: string, ...people: string[]): Promise<string> {
  const [p, t] = [id(name), id(`t_${name}`)];
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: name }, ...people.map((u) => ({ type: "mention", attrs: { kind: "user", targetId: u } }))] }] };
  await upload(
    ola,
    { op: "PUT", table: "page", id: p, data: { workspace_id: W, sort_key: "a", title: name, kind: "page", scope: "workspace" } },
    { op: "PUT", table: "page_share", id: `${gus}:${p}`, data: { level: "view" } },
    { op: "PUT", table: "comment_thread", id: t, data: { page_id: p, block_id: "b_1", anchor_start: null, anchor_end: null, quote: "q" } },
    { op: "PUT", table: "comment", id: id(`c_${name}`), data: { thread_id: t, body: JSON.stringify(body) } },
  );
  return p;
}

beforeAll(async () => {
  const live = await fetch(`${SERVICE}/probes/liveness`).then(
    (r) => r.ok,
    () => false,
  );
  if (!live) throw new Error(`PowerSync isn't reachable at ${SERVICE}: migrate, then start powersync-app (CLAUDE.md, "Commands")`);
  await migrate(pool);
  [ola, max, gus] = [await account("ola"), await account("max"), await account("gus")];
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Notifications')", [W]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest')", [W, ola, max, gus]);
}, 60_000);

afterAll(async () => {
  for (const { db, dir } of clients) {
    await db.disconnectAndClear().catch(() => {});
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  await pool.end();
});

describe("positive", () => {
  it("brings a person their notification live, with what the inbox shows", async () => {
    const db = await device(max);
    const p = await pageMentioning("plan", max);
    const row = (await until(db, on(p))).find((r) => r.page_id === p)!;
    expect(row).toMatchObject({ workspace_id: W, kind: "comment_mention", thread_id: id("t_plan"), block_id: "b_1", actor_id: ola, read_at: null });
    expect(row.excerpt).toMatch(/^plan ?@/);
    expect(row.created_at).toBeTruthy();
  }, 60_000);

  it("shows one read on one device as read on another", async () => {
    const p = await pageMentioning("twice", max);
    const [one, two] = [await device(max), await device(max)];
    const row = (await until(one, on(p))).find((r) => r.page_id === p)!;
    await until(two, on(p));
    await upload(max, { op: "PATCH", table: "notification", id: row.id, data: { read_at: "2026-12-12T00:00:00Z" } });
    await until(two, (rows) => rows.some((r) => r.id === row.id && r.read_at !== null));
  }, 60_000);
});

describe("positive, Slack (M5 PR 5)", () => {
  it("tells everyone in the workspace, guests too, which Slack team it is connected to, and when it no longer is", async () => {
    const team = async (db: AbstractPowerSyncDatabase, wanted: string | null) =>
      expect.poll(() => db.getAll("SELECT id, slack_team FROM workspace"), { timeout: WAIT_MS }).toEqual([{ id: W, slack_team: wanted }]);
    const [forMax, forGus] = [await device(max), await device(gus)];
    for (const db of [forMax, forGus]) await team(db, null);
    await pool.query("INSERT INTO app.slack_install (workspace_id, team_id, team_name, token) VALUES ($1, 'T1', 'Acme', '\\x00')", [W]);
    for (const db of [forMax, forGus]) await team(db, "Acme");
    await pool.query("UPDATE app.slack_install SET broken_at = now() WHERE workspace_id = $1", [W]);
    for (const db of [forMax, forGus]) await team(db, null);
  }, 60_000);

  it("brings a person's choice about Slack to their devices", async () => {
    await upload(gus, { op: "PUT", table: "notification_setting", id: `${gus}:${W}`, data: { workspace_id: W, slack: 0 } });
    const db = await device(gus);
    await expect.poll(async () => (await db.getAll<{ slack: number }>("SELECT slack FROM notification_setting")).map((r) => r.slack), { timeout: WAIT_MS }).toEqual([0]);
  }, 60_000);
});

describe("positive, email settings (M5 PR 3)", () => {
  it("brings a person's setting to their devices, and an unsubscribe made elsewhere, and nobody else's", async () => {
    const settings = async (db: AbstractPowerSyncDatabase, ready: (rows: unknown[]) => boolean) => {
      for (const deadline = Date.now() + WAIT_MS; ; ) {
        const rows = await db.getAll("SELECT id, workspace_id, email FROM notification_setting");
        if (ready(rows)) return rows;
        if (Date.now() > deadline) throw new Error(`timed out: last saw ${JSON.stringify(rows)}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    await upload(gus, { op: "PUT", table: "notification_setting", id: `${gus}:${W}`, data: { workspace_id: W, email: 0 } });
    await upload(max, { op: "PUT", table: "notification_setting", id: `${max}:${W}`, data: { workspace_id: W, email: 1 } });
    const db = await device(max);
    expect(await settings(db, (rows) => rows.length > 0)).toEqual([{ id: `${max}:${W}`, workspace_id: W, email: 1 }]);
    await setEmail(pool, max, W, false);
    expect(await settings(db, (rows) => rows.some((r) => (r as { email: number }).email === 0))).toEqual([{ id: `${max}:${W}`, workspace_id: W, email: 0 }]);
  }, 60_000);
});

describe("negative", () => {
  it("never brings anyone else's", async () => {
    const [forMax, forGus] = [await pageMentioning("max_only", max), await pageMentioning("gus_only", gus)];
    const [maxDb, gusDb] = [await device(max), await device(gus)];
    expect(on(forGus)(await until(maxDb, on(forMax)))).toBe(false);
    expect(on(forMax)(await until(gusDb, on(forGus)))).toBe(false);
  }, 60_000);

  it("takes a page's notifications from a guest whose share is removed, and keeps the rest", async () => {
    const [kept, lost] = [await pageMentioning("kept", gus), await pageMentioning("lost", gus)];
    const db = await device(gus);
    await until(db, (rows) => on(kept)(rows) && on(lost)(rows));
    await upload(ola, { op: "DELETE", table: "page_share", id: `${gus}:${lost}` });
    expect(on(kept)(await until(db, (rows) => !on(lost)(rows)))).toBe(true);
  }, 60_000);
});

describe("edge cases", () => {
  it("takes every notification from someone removed from the workspace", async () => {
    const temp = await account("temp");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [W, temp]);
    const p = await pageMentioning("leaving", temp);
    const db = await device(temp);
    await until(db, on(p));
    await upload(ola, { op: "DELETE", table: "workspace_member", id: `${temp}:${W}` });
    await until(db, (rows) => rows.length === 0);
  }, 60_000);
});

import { column, PowerSyncDatabase, Schema, Table, type AbstractPowerSyncDatabase } from "@powersync/node";
import { databaseUrl, migrate, newPool } from "@workspace/db";
import { DEV_POWERSYNC_SECRET, issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyUpload } from "./upload/apply.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * The favorites stream (powersync/sync-config.yaml; M1b PR 1, decision 0072) against the real PowerSync service: a
 * person's devices get their own stars and nobody else's, and losing a page takes its star. Every check that a row is
 * absent first waits for one the same person should have.
 */

const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const WAIT_MS = 20_000;
const pool = newPool(databaseUrl(), 4);
const run = randomBytes(4).toString("hex");
const id = (name: string) => `${name}_${run}`;
const schema = new Schema({ favorite: new Table({ workspace_id: column.text, page_id: column.text, sort_key: column.text }) });

const clients: Array<{ db: PowerSyncDatabase; dir: string }> = [];
async function device(userId: string): Promise<AbstractPowerSyncDatabase> {
  const dir = mkdtempSync(join(tmpdir(), "fw-powersync-favorites-"));
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: `${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } } });
  clients.push({ db, dir });
  await db.init();
  await db.connect(
    { fetchCredentials: async () => ({ endpoint: SERVICE, token: issueToken({ sub: userId, name: userId }, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }) }), uploadData: async () => {} },
    { retryDelayMs: 200 },
  );
  return db;
}
type Star = { id: string; workspace_id: string; page_id: string; sort_key: string };
async function until(db: AbstractPowerSyncDatabase, ready: (rows: Star[]) => boolean): Promise<Star[]> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const rows = await db.getAll<Star>("SELECT * FROM favorite ORDER BY sort_key, page_id");
    if (ready(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`timed out: last saw ${JSON.stringify(rows)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const on = (page: string) => (rows: Star[]) => rows.some((r) => r.page_id === page);

async function account(name: string): Promise<string> {
  const user = id(name);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  return user;
}
let opCount = 0;
type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> };
async function upload(actor: string, ...ops: RawOp[]): Promise<void> {
  const parsed = parseUpload({
    installId: `psf_${run}`,
    ops: ops.map((o) => ({ op: o.op, table: o.table, id: o.id, ...(o.data === undefined ? {} : { data: o.data }), metadata: JSON.stringify({ opId: `psf_${run}_${++opCount}`, createdAt: Date.now() }) })),
  });
  expect((await applyUpload(pool, actor, parsed)).results.map((r) => r.status)).toEqual(ops.map(() => "applied"));
}
const W = id("w");
let ola: string, max: string, gus: string;
/** A page of Ola's, shared with Gus. */
async function newPage(name: string): Promise<string> {
  const p = id(name);
  await upload(
    ola,
    { op: "PUT", table: "page", id: p, data: { workspace_id: W, sort_key: "a", title: name, kind: "page", scope: "workspace" } },
    { op: "PUT", table: "page_share", id: `${gus}:${p}`, data: { level: "view" } },
  );
  return p;
}
const star = (user: string, page: string, key = "a0000") => upload(user, { op: "PUT", table: "favorite", id: `${user}:${page}`, data: { workspace_id: W, page_id: page, sort_key: key } });

beforeAll(async () => {
  const live = await fetch(`${SERVICE}/probes/liveness`).then(
    (r) => r.ok,
    () => false,
  );
  if (!live) throw new Error(`PowerSync isn't reachable at ${SERVICE}: migrate, then start powersync-app (CLAUDE.md, "Commands")`);
  await migrate(pool);
  [ola, max, gus] = [await account("ola"), await account("max"), await account("gus")];
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Favorites')", [W]);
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
  it("brings a star made on one device to another, where it was moved, and takes it off", async () => {
    const p = await newPage("plan");
    const db = await device(max);
    await star(max, p);
    expect((await until(db, on(p))).find((r) => r.page_id === p)).toEqual({ id: `${max}:${p}`, workspace_id: W, page_id: p, sort_key: "a0000" });
    await upload(max, { op: "PATCH", table: "favorite", id: `${max}:${p}`, data: { sort_key: "Z" } });
    await until(db, (rows) => rows.some((r) => r.page_id === p && r.sort_key === "Z"));
    await upload(max, { op: "DELETE", table: "favorite", id: `${max}:${p}` });
    await until(db, (rows) => !on(p)(rows));
  }, 60_000);
});

describe("negative", () => {
  it("never brings anyone else's, the owner's and a guest's included", async () => {
    const [one, two, three] = [await newPage("one"), await newPage("two"), await newPage("three")];
    await star(max, one);
    await star(gus, two);
    await star(ola, three);
    const [forMax, forGus, forOla] = [await device(max), await device(gus), await device(ola)];
    const pages = async (db: AbstractPowerSyncDatabase, own: string) => (await until(db, on(own))).map((r) => r.page_id).filter((p) => [one, two, three].includes(p));
    expect(await pages(forMax, one)).toEqual([one]);
    expect(await pages(forGus, two)).toEqual([two]);
    expect(await pages(forOla, three)).toEqual([three]);
  }, 60_000);
});

describe("edge cases", () => {
  it("takes the star of a page a guest loses, and every star of someone removed, and keeps the rest", async () => {
    const [kept, lost] = [await newPage("kept"), await newPage("lost")];
    const temp = await account("temp");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [W, temp]);
    for (const who of [gus, temp]) for (const p of [kept, lost]) await star(who, p);
    const [forGus, forTemp] = [await device(gus), await device(temp)];
    for (const db of [forGus, forTemp]) await until(db, (rows) => on(kept)(rows) && on(lost)(rows));
    await upload(ola, { op: "DELETE", table: "page_share", id: `${gus}:${lost}` });
    expect(on(kept)(await until(forGus, (rows) => !on(lost)(rows)))).toBe(true);
    await upload(ola, { op: "DELETE", table: "workspace_member", id: `${temp}:${W}` });
    await until(forTemp, (rows) => rows.length === 0);
  }, 60_000);
});

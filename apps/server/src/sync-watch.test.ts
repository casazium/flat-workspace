import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { newPool } from "@workspace/db";
import { createServer, type AddressInfo, type Socket } from "node:net";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.ts";
import { AGAIN_HOURS, ANSWER_WITHIN_MS, checkpointOf, FIRST_COPY_MS, LOOK_EVERY_MS, lsnNumber, mark, STALLED_AFTER_MS, STOP_WITHIN_MS, syncMail, watchSync, WELL_AFTER_MS, type SyncStatus } from "./sync-watch.ts";

/**
 * Watching that row sync moves (decision 0186), against a stand-in for PowerSync's storage: one table, moved by hand,
 * with the clock moved by hand too. powersync-sync-watch.test.ts does the same with PowerSync itself.
 */
const db = await testDatabase();
const pool = db.pool;
const MINUTE = 60_000;
beforeAll(async () => void (await pool.query("CREATE SCHEMA powersync")));
beforeEach(async () => {
  await pool.query("DROP TABLE IF EXISTS powersync.sync_rules; CREATE TABLE powersync.sync_rules (id serial, state text, last_checkpoint_lsn text); TRUNCATE meta.mail_alert");
  await pool.query("INSERT INTO powersync.sync_rules (state, last_checkpoint_lsn) VALUES ('ACTIVE', '00000000/00000001')");
});
afterEach(() => vi.useRealTimers());
afterAll(() => db.drop());

/** Eight digits each side, as PowerSync writes them. */
const padded = (lsn: string) => lsn.split("/").map((part) => part.padStart(8, "0")).join("/");
const place = (lsn: string | null) => pool.query("UPDATE powersync.sync_rules SET last_checkpoint_lsn = $1 WHERE state = 'ACTIVE'", [lsn]);
/** PowerSync gets past everything written so far. */
const catchUp = async () => place(padded((await pool.query<{ lsn: string }>("SELECT pg_current_wal_insert_lsn()::text AS lsn")).rows[0]!.lsn));
const alerts = async () => (await pool.query<{ about: string; hours: number }>("SELECT about, round(extract(epoch FROM again_at - now()) / 3600)::int AS hours FROM meta.mail_alert WHERE about = 'sync'")).rows;
const open = async () => (await pool.query("SELECT 1 FROM meta.mail_alert WHERE about = 'sync-open'")).rowCount === 1;

function watching({ mail = true, storage = pool as Pick<pg.Pool, "query">, app = pool as Pick<pg.Pool, "query"> } = {}) {
  const mails: Array<{ subject: string; text: string }> = [];
  const log: string[] = [];
  const state = { fail: false, at: Date.parse("2026-12-29T12:00:00Z") };
  const watch = watchSync({
    pool: app as pg.Pool,
    storage: storage as pg.Pool,
    log: (message) => void log.push(message),
    now: () => new Date(state.at),
    send: mail ? async (subject, text) => (state.fail ? Promise.reject(new Error("down")) : void mails.push({ subject, text })) : null,
  });
  /** `n` looks a minute apart, with PowerSync catching up before each or not. */
  const minutes = async (n: number, moving: boolean): Promise<SyncStatus> => {
    for (let i = 0; i < n; i++) {
      if (moving) await catchUp();
      state.at += MINUTE;
      await watch.check();
    }
    return watch.status();
  };
  return { watch, mails, log, state, minutes };
}

describe("positive", () => {
  it("says sync moves once a marker is passed, and keeps saying so on a quiet database", async () => {
    const { watch, mails, log, minutes } = watching();
    expect(watch.status()).toEqual({ state: "starting", waitedS: 0, passedAt: null });
    expect((await watch.check()).state).toBe("starting");
    expect(await minutes(1, true)).toEqual({ state: "moving", waitedS: 0, passedAt: "2026-12-29T12:01:00.000Z" });
    expect(await minutes(30, true)).toEqual({ state: "moving", waitedS: 0, passedAt: "2026-12-29T12:31:00.000Z" });
    expect([mails, log]).toEqual([[], []]);
  });

  it("tells the operator once when sync stops, and once when it has moved again for ten minutes", async () => {
    const { mails, log, minutes } = watching();
    await minutes(2, true);
    expect(await minutes(5, false)).toMatchObject({ state: "stalled", waitedS: 300 });
    expect(mails).toEqual([syncMail(true, 5)]);
    expect(mails[0]!.text).toContain("hasn't moved for 5 minutes");
    expect(log).toEqual(["server: sync: PowerSync hasn't moved for 5 minutes"]);
    await minutes(30, false);
    expect(mails).toHaveLength(1);
    expect(await alerts()).toEqual([{ about: "sync", hours: 24 }]);

    expect((await minutes(1, true)).state).toBe("moving");
    expect(log.at(-1)).toBe("server: sync: PowerSync is moving again");
    await minutes(8, true);
    expect(mails).toHaveLength(1);
    await minutes(1, true);
    expect(mails).toEqual([syncMail(true, 5), syncMail(false)]);
    expect([await alerts(), await open()]).toEqual([[{ about: "sync", hours: AGAIN_HOURS }], false]);
    await minutes(20, true);
    expect(mails).toHaveLength(2);
  });

  it("answers an uptime service at /api/health/sync, with the figures only for a request from inside", async () => {
    let status: SyncStatus | null = { state: "moving", waitedS: 0, passedAt: "2026-12-29T12:00:00.000Z" };
    const server = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, syncStatus: () => status });
    const ask = async (headers = {}) => {
      const response = await server.inject({ method: "GET", url: "/api/health/sync", headers });
      return [response.statusCode, response.json()];
    };
    const outside = { "x-real-ip": "203.0.113.9" };
    expect(await ask(outside)).toEqual([200, { ok: true, sync: "moving" }]);
    expect(await ask()).toEqual([200, { ok: true, sync: "moving", waitedS: 0, passedAt: "2026-12-29T12:00:00.000Z" }]);
    for (const state of ["starting", "behind"] as const) {
      status = { state, waitedS: 60, passedAt: null };
      expect(await ask(outside)).toEqual([200, { ok: true, sync: state }]);
    }
    status = { state: "stalled", waitedS: 300, passedAt: null };
    expect(await ask(outside)).toEqual([503, { ok: false, sync: "stalled" }]);
    // The deployment's own check of the API is another address, which a stopped sync leaves alone.
    expect((await server.inject({ method: "GET", url: "/api/health", headers: outside })).statusCode).toBe(200);
    status = null;
    expect(await ask()).toEqual([503, { ok: false, sync: "unwatched" }]);
    await server.close();
  });

  it("looks at once when started, then every minute, until it is stopped", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { watch } = watching();
    const looks = vi.spyOn(pool, "query");
    const reads = () => looks.mock.calls.filter(([sql]) => (sql as unknown as pg.QueryConfig).text.includes("last_checkpoint_lsn AS lsn")).length;
    try {
      watch.start();
      watch.start();
      await watch.check();
      expect(reads()).toBe(1);
      vi.advanceTimersByTime(LOOK_EVERY_MS);
      await watch.check();
      expect(reads()).toBe(2);
      await watch.stop();
      vi.advanceTimersByTime(5 * LOOK_EVERY_MS);
      expect(reads()).toBe(2);
      await watch.stop();
    } finally {
      looks.mockRestore();
    }
  });
});

describe("negative", () => {
  it("counts a checkpoint that can't be read as one that doesn't move", async () => {
    const down = { on: false };
    const storage = { query: (sql: pg.QueryConfig) => (down.on ? Promise.reject(new Error("refused")) : pool.query(sql)) } as unknown as pg.Pool;
    const { log, minutes } = watching({ storage });
    await minutes(2, true);
    down.on = true;
    expect((await minutes(4, true)).state).toBe("behind");
    expect((await minutes(1, true)).state).toBe("stalled");
    expect(log.filter((line) => line.includes("can't be read"))).toHaveLength(5);
    down.on = false;
    expect((await minutes(1, true)).state).toBe("moving");
  });

  it("doesn't wait an hour for a storage it can never read", async () => {
    const storage = { query: () => Promise.reject(new Error("password authentication failed")) } as unknown as pg.Pool;
    const { minutes } = watching({ storage });
    expect((await minutes(5, false)).state).toBe("starting");
    expect((await minutes(1, false)).state).toBe("stalled");
  });

  it("gives up on a database that hangs, rather than hanging with it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { watch, log } = watching({ storage: { query: () => new Promise(() => {}) } as unknown as pg.Pool, app: { query: () => new Promise(() => {}) } as unknown as pg.Pool, mail: false });
    const look = watch.check();
    await vi.advanceTimersByTimeAsync(ANSWER_WITHIN_MS);
    await vi.advanceTimersByTimeAsync(ANSWER_WITHIN_MS);
    await vi.advanceTimersByTimeAsync(ANSWER_WITHIN_MS);
    await vi.advanceTimersByTimeAsync(ANSWER_WITHIN_MS);
    expect((await look).state).toBe("starting");
    expect(log).toEqual(["server: sync: PowerSync's checkpoint can't be read", "server: sync: a marker can't be written"]);
  });

  it("doesn't blame sync when it is the database that can't take a marker", async () => {
    const app = { query: () => Promise.reject(new Error("down")) } as unknown as pg.Pool;
    const { minutes, log } = watching({ app, mail: false });
    expect(await minutes(10, false)).toEqual({ state: "starting", waitedS: 0, passedAt: null });
    expect(log.every((line) => line === "server: sync: a marker can't be written")).toBe(true);
  });

  it("tries an email that failed again, an hour later for a stall and at the next look for its end", async () => {
    const { mails, log, state, minutes } = watching();
    await minutes(2, true);
    state.fail = true;
    await minutes(5, false);
    expect(await alerts()).toEqual([{ about: "sync", hours: 1 }]);
    expect(log.at(-1)).toBe("server: sync: telling the operator failed");
    state.fail = false;
    await minutes(3, false);
    expect(mails).toEqual([]);
    await pool.query("UPDATE meta.mail_alert SET again_at = now()");
    await minutes(1, false);
    expect(mails).toEqual([syncMail(true, 9)]);

    state.fail = true;
    await minutes(10, true);
    expect(await open()).toBe(true);
    state.fail = false;
    await minutes(1, true);
    expect(mails.at(-1)).toEqual(syncMail(false));
  });

  it("still answers and logs a stall when there is nobody to email", async () => {
    const { log, minutes } = watching({ mail: false });
    await minutes(2, true);
    expect((await minutes(5, false)).state).toBe("stalled");
    expect(log).toHaveLength(1);
    expect(await alerts()).toEqual([]);
  });

  it("refuses what isn't a place in the write-ahead log, and passes on what isn't a missing table", async () => {
    for (const bad of ["", "0", "0/", "/0", "0/0/0", "G/0", "000000001/0", "0/0 "]) expect(() => lsnNumber(bad), bad).toThrow(RangeError);
    await expect(checkpointOf({ query: () => Promise.reject(Object.assign(new Error("no"), { code: "42501" })) } as unknown as pg.Pool)).rejects.toThrow("no");
  });
});

describe("edge cases", () => {
  it("isn't a stall a moment before five minutes, and is one at five", async () => {
    const { watch, state, minutes } = watching();
    await minutes(2, true);
    await minutes(4, false);
    state.at += MINUTE - 1;
    expect((await watch.check()).state).toBe("behind");
    state.at += 1;
    expect((await watch.check()).state).toBe("stalled");
    expect(STALLED_AFTER_MS).toBe(5 * MINUTE);
  });

  it("isn't a stall when sync is behind but moving, however long it takes", async () => {
    const { mails, minutes } = watching();
    await minutes(2, true);
    const start = lsnNumber((await pool.query<{ lsn: string }>("SELECT last_checkpoint_lsn AS lsn FROM powersync.sync_rules")).rows[0]!.lsn);
    for (let i = 1; i <= 30; i++) {
      // Every fourth minute a little nearer, and never there.
      if (i % 4 === 0) await place(padded(`${((start - 1000n + BigInt(i)) >> 32n).toString(16)}/${((start - 1000n + BigInt(i)) & 0xffffffffn).toString(16)}`));
      expect((await minutes(1, false)).state).toBe("behind");
    }
    expect(mails).toEqual([]);
    expect((await minutes(1, true)).state).toBe("moving");
  });

  it("gives a first copy an hour, with no table yet, no active copy, or one without a checkpoint", async () => {
    const { mails, minutes } = watching();
    await pool.query("DROP TABLE powersync.sync_rules");
    expect((await minutes(20, false)).state).toBe("starting");
    await pool.query("CREATE TABLE powersync.sync_rules (id serial, state text, last_checkpoint_lsn text); INSERT INTO powersync.sync_rules (state) VALUES ('PROCESSING')");
    expect((await minutes(20, false)).state).toBe("starting");
    await pool.query("UPDATE powersync.sync_rules SET state = 'ACTIVE'");
    // The first look only writes the marker, so the hour is up at the 61st.
    expect(await minutes(20, false)).toMatchObject({ state: "starting", waitedS: FIRST_COPY_MS / 1000 - 60 });
    expect(mails).toEqual([]);
    expect((await minutes(1, false)).state).toBe("stalled");
    expect(mails).toHaveLength(1);
  });

  it("reads the active copy's checkpoint while the next one is made, and the newer of two", async () => {
    await pool.query("INSERT INTO powersync.sync_rules (state, last_checkpoint_lsn) VALUES ('PROCESSING', '00000000/00000009')");
    expect(await checkpointOf(pool)).toBe("00000000/00000001");
    await pool.query("INSERT INTO powersync.sync_rules (state, last_checkpoint_lsn) VALUES ('ACTIVE', '00000000/00000005')");
    expect(await checkpointOf(pool)).toBe("00000000/00000005");
  });

  it("isn't fooled by a machine that slept, or a clock set back", async () => {
    const { watch, state, minutes, mails } = watching();
    await minutes(2, true);
    await minutes(1, false);
    state.at += 8 * 60 * MINUTE;
    expect(await watch.check()).toMatchObject({ state: "behind", waitedS: 180 });
    state.at -= 24 * 60 * MINUTE;
    expect(await watch.check()).toMatchObject({ state: "behind", waitedS: 180 });
    expect(mails).toEqual([]);
  });

  it("tells once when two servers watch, or one restarts during a stall", async () => {
    const [a, b] = [watching(), watching()];
    await a.minutes(2, true);
    await b.minutes(2, true);
    for (let i = 0; i < 6; i++) await Promise.all([a.minutes(1, false), b.minutes(1, false)]);
    const c = watching();
    await c.minutes(7, false);
    expect(c.watch.status().state).toBe("stalled");
    expect(a.mails.length + b.mails.length + c.mails.length).toBe(1);
    // The one that restarted after it can still tell of the end.
    await c.minutes(12, true);
    expect(c.mails).toEqual([syncMail(false)]);
  });

  it("tells of a stall that comes and goes once a day, and again after it", async () => {
    const { mails, minutes } = watching();
    for (let i = 0; i < 4; i++) {
      await minutes(5, true);
      await minutes(6, false);
    }
    expect(mails).toHaveLength(1);
    await pool.query("UPDATE meta.mail_alert SET again_at = now()");
    await minutes(1, false);
    expect(mails).toHaveLength(2);
    expect(WELL_AFTER_MS).toBeGreaterThan(5 * MINUTE);
  });

  it("counts a storage made anew as movement, though its checkpoint is lower", async () => {
    const { minutes } = watching();
    await minutes(2, true);
    await minutes(4, false);
    await place("00000000/00000002");
    expect(await minutes(1, false)).toMatchObject({ state: "behind", waitedS: 0 });
  });

  it("compares places across the 4 GB mark, padded or not", async () => {
    expect(lsnNumber("1/0")).toBeGreaterThan(lsnNumber("0/FFFFFFFF"));
    expect(lsnNumber("10/0")).toBeGreaterThan(lsnNumber("9/0"));
    expect(lsnNumber("00000016/B374D848")).toBe(lsnNumber("16/b374d848"));
    expect(lsnNumber("FFFFFFFF/FFFFFFFF")).toBe(2n ** 64n - 1n);
    expect(lsnNumber(await mark(pool))).toBeLessThan(lsnNumber(await mark(pool)));
  });

  it("waits for one marker at a time, so a sync that is minutes behind is still seen to pass it", async () => {
    const markers: string[] = [];
    const app = {
      query: async (...args: unknown[]) => {
        const result = await (pool.query as (...a: unknown[]) => Promise<pg.QueryResult<{ lsn?: string }>>)(...args);
        if ((args[0] as pg.QueryConfig).text.includes("pg_logical_emit_message")) markers.push(result.rows[0]!.lsn!);
        return result;
      },
    } as unknown as Pick<pg.Pool, "query">;
    const { minutes } = watching({ app });
    await minutes(3, false);
    expect(markers).toHaveLength(1);
    await place(padded(markers[0]!));
    expect(await minutes(1, false)).toMatchObject({ state: "moving", waitedS: 0 });
    expect(markers).toHaveLength(2);
  });

  it("doesn't email in turns when one server can't read what another can", async () => {
    const blind = watching({ storage: { query: () => Promise.reject(new Error("refused")) } as unknown as pg.Pool });
    const well = watching();
    await well.minutes(15, true);
    for (let i = 0; i < 120; i++) {
      await blind.minutes(1, false);
      await well.minutes(1, true);
    }
    expect(blind.watch.status().state).toBe("stalled");
    expect([blind.mails.length, well.mails.length]).toEqual([1, 1]);
    // Six hours on, one more of each.
    await pool.query("UPDATE meta.mail_alert SET again_at = now()");
    for (let i = 0; i < 60; i++) {
      await blind.minutes(1, false);
      await well.minutes(1, true);
    }
    expect([blind.mails.length, well.mails.length]).toEqual([2, 2]);
  });

  it("goes on saying stalled after a restart during a stall it told of, until sync moves", async () => {
    const before = watching();
    await before.minutes(2, true);
    await before.minutes(5, false);
    const { watch, minutes, mails } = watching();
    expect(await watch.check()).toMatchObject({ state: "stalled", waitedS: STALLED_AFTER_MS / 1000 });
    expect((await minutes(3, false)).state).toBe("stalled");
    expect((await minutes(1, true)).state).toBe("moving");
    expect(mails).toEqual([]);
    await minutes(9, true);
    expect(mails).toEqual([syncMail(false)]);
    expect((await watching().watch.check()).state).toBe("starting");
  });

  it("starts the five minutes again after the whole database was down, and keeps a stall that was there before", async () => {
    const down = { on: false };
    const db = { query: (sql: pg.QueryConfig) => (down.on ? Promise.reject(new Error("ECONNREFUSED")) : pool.query(sql)) } as unknown as pg.Pool;
    const { minutes, mails } = watching({ storage: db, app: db });
    await minutes(2, true);
    down.on = true;
    expect(await minutes(30, false)).toMatchObject({ state: "behind", waitedS: 0 });
    down.on = false;
    // PowerSync hasn't tried again yet.
    expect((await minutes(3, false)).state).toBe("behind");
    expect((await minutes(1, true)).state).toBe("moving");
    expect(mails).toEqual([]);
    await minutes(5, false);
    down.on = true;
    expect(await minutes(3, false)).toMatchObject({ state: "stalled", waitedS: 300 });
    down.on = false;
    expect(await minutes(1, false)).toMatchObject({ state: "stalled", waitedS: 360 });
    expect(mails).toHaveLength(1);
  });

  it("sees a copy whose replication PowerSync gave up as standing still, also just after a restart", async () => {
    await catchUp();
    await pool.query("UPDATE powersync.sync_rules SET state = 'ERRORED'; INSERT INTO powersync.sync_rules (state) VALUES ('PROCESSING')");
    const { minutes } = watching();
    expect((await minutes(5, false)).state).toBe("starting");
    expect((await minutes(1, false)).state).toBe("stalled");
  });

  it("isn't fooled by a checkpoint that stands still beyond the log's end", async () => {
    await place("0FFFFFFF/00000000");
    const { minutes } = watching();
    expect((await minutes(5, false)).state).toBe("starting");
    expect((await minutes(1, false)).state).toBe("stalled");
  });

  it("stops within two seconds of a look that hangs, and that look tells nobody", async () => {
    let fail: ((error: Error) => void) | null = null;
    const hang = { on: false };
    const storage = { query: (sql: pg.QueryConfig) => (hang.on ? new Promise((_, reject) => (fail = reject)) : pool.query(sql)) } as unknown as pg.Pool;
    const { watch, log, mails, state, minutes } = watching({ storage });
    await minutes(2, true);
    await minutes(4, false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    hang.on = true;
    // The look that would find the stall, and email about it.
    state.at += MINUTE;
    const look = watch.check();
    let done = false;
    const stopping = watch.stop().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(STOP_WITHIN_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    vi.useRealTimers();
    fail!(new Error("closed"));
    expect((await look).state).toBe("stalled");
    expect([log, mails, await alerts()]).toEqual([["server: sync: PowerSync's checkpoint can't be read"], [], []]);
  });

  it("lets go of the connection to a server that takes it and never answers", async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => void sockets.push(socket.on("error", () => {})));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const hung = newPool(`postgres://nobody@127.0.0.1:${(server.address() as AddressInfo).port}/none`, 2, 100);
    try {
      for (let i = 0; i < 4; i++) await expect(checkpointOf(hung)).rejects.toThrow(/timeout/);
      expect([hung.totalCount, hung.waitingCount]).toEqual([0, 0]);
      await hung.end();
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });

  it("lets go of the connection to a database that lets it in and then never answers", async () => {
    const sockets: Socket[] = [];
    let asked = () => {};
    const question = new Promise<void>((resolve) => (asked = resolve));
    const server = createServer((socket) => {
      sockets.push(socket.on("error", () => {}));
      // "You're in", and "ready for a query", in Postgres's protocol; then nothing.
      socket.once("data", () => {
        socket.on("data", () => asked());
        socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const hung = newPool(`postgres://nobody@127.0.0.1:${(server.address() as AddressInfo).port}/none`, 2);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const refused = expect(checkpointOf(hung)).rejects.toThrow(/timeout/);
      await question;
      expect(hung.totalCount).toBe(1);
      await vi.advanceTimersByTimeAsync(ANSWER_WITHIN_MS);
      await refused;
      expect(hung.totalCount).toBe(0);
      await hung.end();
    } finally {
      vi.useRealTimers();
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  });
});

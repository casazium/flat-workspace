import { ACCESS_CHANNEL, newPool, notifyAccess, type AccessNotice } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { sleep, until } from "./harness.ts";
import { listenForAccess } from "./notices.ts";

/** The access-notice listener on its own (M2 PR 6b): delivery, reconnecting, and letting go of its connection. */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

function record() {
  const notices: AccessNotice[] = [];
  let connects = 0;
  return { notices, connects: () => connects, handlers: { onNotice: (n: AccessNotice) => void notices.push(n), onConnected: () => void connects++ } };
}
const listening = async () => (await pool.query("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query = $1", [`LISTEN ${ACCESS_CHANNEL}`])).rows as { pid: number }[];

describe("positive", () => {
  it("hears each notice sent after it is ready, and says when it connects", async () => {
    const r = record();
    const listener = listenForAccess(pool, r.handlers);
    await listener.ready;
    expect(r.connects()).toBe(1);
    await notifyAccess(pool, { users: ["u_1", "u_2"] });
    await notifyAccess(pool, { workspace: "w_1" });
    await until(() => r.notices.length === 2, "both notices");
    expect(r.notices).toEqual([{ users: ["u_1", "u_2"] }, { workspace: "w_1" }]);
    await listener.stop();
  });
});

describe("negative", () => {
  it("ignores payloads it can't read and other channels", async () => {
    const r = record();
    const listener = listenForAccess(pool, r.handlers);
    await listener.ready;
    await pool.query("SELECT pg_notify($1, 'garbage'), pg_notify('other_channel', '{\"u\":[\"x\"]}')", [ACCESS_CHANNEL]);
    const client = (await pool.connect()) as pg.PoolClient;
    await client.query("LISTEN other_channel");
    await notifyAccess(pool, { pages: ["p_last"] });
    await until(() => r.notices.length > 0, "the readable notice");
    expect(r.notices).toEqual([{ pages: ["p_last"] }]);
    client.release();
    await listener.stop();
  });

  it("keeps trying while the database can't be reached, and stops trying when stopped", async () => {
    const dead = newPool("postgres://nobody:nothing@127.0.0.1:1/none", 1);
    const r = record();
    const listener = listenForAccess(dead, r.handlers, { retryMs: 10 });
    await listener.ready;
    expect(r.connects()).toBe(0);
    await listener.stop();
    await dead.end();
  });
});

describe("edge cases", () => {
  it("reconnects after its connection is killed, and hears notices again", async () => {
    const r = record();
    const listener = listenForAccess(pool, r.handlers, { retryMs: 10 });
    await listener.ready;
    const [first] = await listening();
    await pool.query("SELECT pg_terminate_backend($1)", [first!.pid]);
    await until(() => r.connects() === 2, "a second connection");
    await notifyAccess(pool, { users: ["u_after"] });
    await until(() => r.notices.length === 1, "a notice after reconnecting");
    await listener.stop();
    await until(async () => (await listening()).length === 0, "no listener left");
  });

  it("stops before it has connected, and twice, without leaving a connection", async () => {
    const r = record();
    const listener = listenForAccess(pool, r.handlers);
    await listener.stop();
    await listener.stop();
    await sleep(100);
    expect(r.connects()).toBe(0);
    expect(await listening()).toEqual([]);
  });

  it("gives up a connection whose LISTEN fails, and tries again", async () => {
    let calls = 0;
    const flaky = {
      connect: async () => {
        const client = await pool.connect();
        if (++calls === 1) {
          const query = client.query.bind(client);
          (client as { query: unknown }).query = async (sql: string) => {
            if (sql.startsWith("LISTEN")) throw new Error("refused");
            return query(sql);
          };
        }
        return client;
      },
    } as unknown as pg.Pool;
    const r = record();
    const listener = listenForAccess(flaky, r.handlers, { retryMs: 10 });
    await listener.ready;
    await until(() => r.connects() === 1, "the second try connects");
    expect(calls).toBe(2);
    await listener.stop();
  });
});

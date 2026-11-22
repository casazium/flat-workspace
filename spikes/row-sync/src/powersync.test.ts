import type { Server } from "node:http";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "./db.ts";
import { until } from "./engine.ts";
import { issueToken } from "./jwt.ts";
import { PgBackend } from "./pg-backend.ts";
import { makeConnector, PowerSyncClient, type PowerSyncOptions } from "./powersync.ts";
import { initialSync, liveUpdate, offlineConflict, offlineEdit, permissionScope, queryLatency, revocation, settle } from "./scenarios.ts";

// Integration tests against the real PowerSync service (`docker compose up -d` in spikes/row-sync).
const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8089";
let client: pg.Client;
let pool: pg.Pool;
let backend: PgBackend;
let http: { server: Server; url: string };
let opts: PowerSyncOptions;
const open: PowerSyncClient[] = [];
const make = async (user: string, extra: Partial<PowerSyncOptions> = {}) => {
  const c = await PowerSyncClient.create(user, { ...opts, ...extra });
  open.push(c);
  return c;
};
const ready = async (user: string, extra: Partial<PowerSyncOptions> = {}) => {
  const c = await make(user, extra);
  await c.waitForInitialSync(30_000);
  return c;
};

beforeAll(async () => {
  client = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
  backend = new PgBackend(client);
  http = await startServer();
  opts = { serviceUrl: SERVICE, writeUrl: http.url };
  await seed(client, { rowsA: 10_000, rowsB: 2_000 });
  for (const user of ["alice", "carol"]) await settle((u) => PowerSyncClient.create(u, opts), backend, user);
}, 120_000);
afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => undefined);
});
afterAll(async () => {
  await new Promise((r) => http.server.close(r));
  await pool.end();
  await client.end();
});

async function startServer() {
  const { startWriteServer } = await import("./writes.ts");
  return startWriteServer(pool);
}

describe("PowerSync scenarios", { timeout: 90_000 }, () => {
  describe("positive", () => {
    it("syncs exactly the user's workspace on first connect (10,000 rows for alice, 2,000 for carol)", async () => {
      expect(await initialSync((u) => make(u), backend, "alice")).toMatchObject({ rows: 10_000 });
      expect(await initialSync((u) => make(u), backend, "carol")).toMatchObject({ rows: 2_000 });
    });

    it("answers the filtered, sorted view correctly and under 200 ms", async () => {
      const result = await queryLatency(await ready("alice"), backend, 10);
      expect(result.resultRows).toBeGreaterThan(2_000);
      expect(result.median).toBeLessThan(200);
    });

    it("never sends a row from another workspace", async () => {
      expect(await permissionScope(await ready("bob"), backend)).toEqual({ rows: 10_000 });
      expect(await permissionScope(await ready("carol"), backend)).toEqual({ rows: 2_000 });
    });

    it("delivers a server-side edit", async () => {
      expect((await liveUpdate(await ready("alice"), backend, "db-a-r11")).ms).toBeLessThan(10_000);
    });

    it("queues an offline edit and uploads it on reconnect", async () => {
      await offlineEdit(await ready("alice"), backend, "db-a-r12");
    });

    it("converges after two users edit the same row offline", async () => {
      const result = await offlineConflict(await ready("alice"), await ready("bob"), backend, "db-a-r13");
      expect(result.winner).toBe("last writer");
    });

    it("removes a workspace's rows when the user's membership is removed", async () => {
      expect(await revocation(await ready("bob"), backend, "ws-a")).toMatchObject({ removedRows: 10_000 });
      await settle((u) => PowerSyncClient.create(u, opts), backend, "bob");
    });
  });

  describe("negative", () => {
    it("drops a write the server rejects, and the row reverts to the server's value", async () => {
      const alice = await ready("alice");
      const serverTitle = (await backend.row("db-a-r20"))?.title;
      await alice.updateRow("db-a-r20", { status: "lost" as never }); // violates the CHECK constraint → 422
      await until(async () => alice.connector.rejected === 1 && (await alice.pendingWrites()) === 0, "the rejection", 15_000);
      await until(async () => (await alice.allRows()).find((r) => r.id === "db-a-r20")?.status !== ("lost" as never), "local revert", 15_000);
      expect((await backend.row("db-a-r20"))?.title).toBe(serverTitle);
    });

    it("keeps a write queued while the server fails, and sends it once the server recovers", async () => {
      let failing = true;
      const flaky: typeof fetch = async (input, init) => (failing ? new Response("down", { status: 503 }) : fetch(input, init));
      const alice = await ready("alice", { fetchImpl: flaky });
      await alice.updateRow("db-a-r21", { title: "after outage" });
      await new Promise((r) => setTimeout(r, 1_000));
      expect(await alice.pendingWrites()).toBe(1);
      expect((await backend.row("db-a-r21"))?.title).not.toBe("after outage");
      failing = false;
      await until(async () => (await backend.row("db-a-r21"))?.title === "after outage", "the retried upload", 20_000);
    });

    it("never syncs with a token PowerSync can't verify", async () => {
      const bad = await PowerSyncClient.create("alice", opts);
      open.push(bad);
      bad.connector.fetchCredentials = async () => ({ endpoint: SERVICE, token: issueToken("alice", { secret: "wrong" }) });
      await bad.goOffline();
      await bad.goOnline();
      await expect(bad.waitForInitialSync(3_000)).rejects.toThrow();
      expect(await bad.allRows()).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("gives a user who belongs nowhere an empty, completed sync", async () => {
      expect(await initialSync((u) => make(u), backend, "mallory")).toMatchObject({ rows: 0 });
    });

    it("refuses to edit a row that isn't on the client (another workspace's row)", async () => {
      const alice = await ready("alice");
      await expect(alice.updateRow("db-b-r1", { title: "x" })).rejects.toThrow(/isn't on this client/);
    });

    it("documents revocation with a stuck upload: rows stay until the queue drains, then go", async () => {
      let failing = true;
      const flaky: typeof fetch = async (input, init) => (failing ? new Response("down", { status: 503 }) : fetch(input, init));
      const bob = await ready("bob", { fetchImpl: flaky });
      await bob.updateRow("db-a-r30", { title: "stuck" });
      await backend.removeMember("ws-a", "bob");
      try {
        await new Promise((r) => setTimeout(r, 2_000));
        const stillThere = (await bob.allRows()).length;
        failing = false; // the queued write now reaches the server, which refuses it (403): bob is no longer a member
        await until(async () => (await bob.allRows()).length === 0, "rows to leave after the queue drains", 30_000);
        expect(bob.connector.rejected).toBe(1);
        expect(stillThere).toBe(10_000); // PowerSync doesn't advance to the revoking checkpoint while uploads are queued
        expect((await backend.row("db-a-r30"))?.title).not.toBe("stuck");
      } finally {
        await backend.addMember("ws-a", "bob");
      }
    });

    it("connects several clients in one process at once (each needs its own database file name)", async () => {
      const clients = await Promise.all(["alice", "bob", "carol"].map((u) => ready(u)));
      expect(await Promise.all(clients.map(async (c) => (await c.allRows()).length))).toEqual([10_000, 10_000, 2_000]);
    });

    it("makeConnector does nothing when the queue is empty", async () => {
      const calls: unknown[] = [];
      const connector = makeConnector("alice", { ...opts, fetchImpl: (async (...a: unknown[]) => (calls.push(a), new Response())) as typeof fetch });
      await connector.uploadData({ getNextCrudTransaction: async () => null } as never);
      expect(calls).toEqual([]);
    });
  });
});

import type { Server } from "node:http";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "../db.ts";
import { until } from "../engine.ts";
import type { Result } from "./apply.ts";
import { PageClient } from "./client.ts";
import { startUploadServer } from "./server.ts";
import { addMember, insertTree, resetPages, share } from "./world.ts";

// M2's write contract and guest model against the real PowerSync service (`docker compose up -d --wait`).
const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8089";
let db: pg.Client;
let pool: pg.Pool;
let http: { server: Server; url: string };
/** Responses to drop, by user: the server commits, then the reply is lost. */
const drop = new Map<string, number>();
const uploads: { user: string; results: Result[] }[] = [];
const open: PageClient[] = [];

const device = async (user: string) => {
  const c = await PageClient.open(user, { serviceUrl: SERVICE, uploadUrl: `${http.url}/sync/upload` });
  open.push(c);
  await c.waitForFirstSync(30_000);
  return c;
};
const pgPage = async (id: string) => (await db.query("SELECT title, parent_id FROM page WHERE id = $1", [id])).rows[0];
const drained = (c: PageClient) => until(async () => (await c.pendingWrites()) === 0, `${c.userId}'s queue to drain`, 20_000);

beforeAll(async () => {
  db = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 6 });
  http = await startUploadServer(pool, {
    afterCommit: (user, results) => {
      uploads.push({ user, results });
      const left = drop.get(user) ?? 0;
      if (left === 0) return undefined;
      drop.set(user, left - 1);
      return "drop";
    },
  });
  await seed(db, { rowsA: 0, rowsB: 0 });
}, 60_000);
beforeEach(async () => {
  await resetPages(db);
  await insertTree(db, { workspaceId: "ws-a", prefix: "a", count: 10, fanout: 3 });
  await insertTree(db, { workspaceId: "ws-a", prefix: "b", count: 5 });
  await insertTree(db, { workspaceId: "ws-b", prefix: "x", count: 3 });
  drop.clear();
  uploads.length = 0;
});
afterEach(async () => {
  for (const c of open.splice(0)) await c.close().catch(() => undefined);
});
afterAll(async () => {
  await new Promise((r) => http.server.close(r));
  await pool.end();
  await db.end();
});

describe("M2 contract over PowerSync", { timeout: 90_000 }, () => {
  describe("positive", () => {
    it("syncs a member's workspace pages and their own Private pages, nothing else", async () => {
      await insertTree(db, { workspaceId: "ws-a", prefix: "pb", count: 2, scope: "private", ownerId: "bob" });
      await insertTree(db, { workspaceId: "ws-a", prefix: "pa", count: 2, scope: "private", ownerId: "alice" });
      const bob = await device("bob");
      await until(async () => (await bob.count("page")) === 17, "bob's 15 workspace pages and 2 private ones", 20_000);
      const ids = (await bob.pages()).map((p) => p.id);
      expect(ids.filter((id) => id.startsWith("x-") || id.startsWith("pa-"))).toEqual([]);
    });

    it("uploads creates, renames and deletes with their opIds, and drains the queue", async () => {
      const alice = await device("alice");
      await until(async () => (await alice.count("page")) === 15, "alice's pages", 20_000);
      await alice.create({ id: "n-1", workspace_id: "ws-a", parent_id: "a-0", title: "Made on a device", sort_key: "z" });
      await alice.update("a-1", { title: "Renamed on a device" });
      await alice.update("b-4", { trashed_at: "2026-12-06T00:00:00Z" });
      await alice.remove("b-4");
      await drained(alice);
      expect(await pgPage("n-1")).toEqual({ title: "Made on a device", parent_id: "a-0" });
      expect((await pgPage("a-1")).title).toBe("Renamed on a device");
      expect(await pgPage("b-4")).toBeUndefined();
      expect(alice.connector.couldntSave).toEqual([]);
      const statuses = uploads.flatMap((u) => u.results.map((r) => r.status));
      expect(statuses).toEqual(["applied", "applied", "applied", "applied"]);
    });

    it("survives a lost response: the retry is a duplicate and nothing applies twice", async () => {
      const alice = await device("alice");
      await until(async () => (await alice.count("page")) === 15, "alice's pages", 20_000);
      drop.set("alice", 1);
      await alice.create({ id: "n-1", workspace_id: "ws-a", title: "Once", sort_key: "a" });
      await drained(alice);
      expect(uploads.map((u) => u.results.map((r) => r.status))).toEqual([["applied"], ["duplicate"]]);
      expect(uploads[1]!.results[0]).toMatchObject({ originalStatus: "applied" });
      expect((await db.query("SELECT count(*)::int AS n FROM write_ledger")).rows[0].n).toBe(1);
      expect(alice.connector.couldntSave).toEqual([]);
    });

    it("syncs a guest's 1,001 shared pages through one guest_page bucket, and none of the page table", async () => {
      await addMember(db, "ws-a", "gina", "guest");
      await insertTree(db, { workspaceId: "ws-a", prefix: "g", count: 1_001, fanout: 20 });
      await share(pool, "ws-a", "g-0", "gina", "view");
      const gina = await device("gina");
      await until(async () => (await gina.count("guest_page")) === 1_001, "gina's 1,001 guest pages", 30_000);
      expect(await gina.count("page")).toBe(0);
      expect(await gina.count("member")).toBe(0);
    });
  });

  describe("negative", () => {
    it("completes a transaction with one rejected operation, reports it, and restores server state", async () => {
      const alice = await device("alice");
      await until(async () => (await alice.count("page")) === 15, "alice's pages", 20_000);
      // One local transaction: two good renames around a move that makes a cycle.
      await alice.db.writeTransaction(async (tx) => {
        const meta = () => JSON.stringify({ opId: crypto.randomUUID(), createdAt: Date.now() });
        await tx.execute("UPDATE page SET title = 'one', _metadata = ? WHERE id = 'b-1'", [meta()]);
        await tx.execute("UPDATE page SET parent_id = 'a-4', _metadata = ? WHERE id = 'a-0'", [meta()]);
        await tx.execute("UPDATE page SET title = 'three', _metadata = ? WHERE id = 'b-2'", [meta()]);
      });
      await drained(alice);
      expect(uploads.map((u) => u.results.map((r) => r.status))).toEqual([["applied", "rejected:cycle", "applied"]]);
      expect(alice.connector.couldntSave).toMatchObject([{ id: "a-0", reason: "rejected:cycle" }]);
      // Server state replaces the rejected local change at the next checkpoint.
      await until(async () => (await alice.pages()).find((p) => p.id === "a-0")?.parent_id === null, "a-0 back at the top", 20_000);
      expect((await pgPage("b-2")).title).toBe("three");
    });

    it("converges when two offline devices make a cycle together: the later upload is rejected", async () => {
      const alice = await device("alice");
      const bob = await device("bob");
      for (const c of [alice, bob]) await until(async () => (await c.count("page")) === 15, "pages", 20_000);
      await alice.goOffline();
      await bob.goOffline();
      await alice.update("b-0", { parent_id: "a-0" });
      await bob.update("a-0", { parent_id: "b-0" });
      await alice.goOnline();
      await drained(alice);
      await bob.goOnline();
      await drained(bob);
      expect(bob.connector.couldntSave).toMatchObject([{ id: "a-0", reason: "rejected:cycle" }]);
      const parents = async (c: PageClient) => (await c.pages()).filter((p) => p.id === "a-0" || p.id === "b-0").map((p) => p.parent_id);
      for (const c of [alice, bob]) await until(async () => JSON.stringify(await parents(c)) === JSON.stringify([null, "a-0"]), `${c.userId} to converge`, 20_000);
    });

    it("drains a removed member's poisoned queue and removes the workspace's rows from the device", async () => {
      const bob = await device("bob");
      await until(async () => (await bob.count("page")) === 15, "bob's pages", 20_000);
      await bob.goOffline();
      await bob.update("a-1", { title: "Written before removal" });
      await bob.create({ id: "n-1", workspace_id: "ws-a", parent_id: "a-1", title: "Also", sort_key: "a" });
      await db.query("DELETE FROM member WHERE user_id = 'bob' AND workspace_id = 'ws-a'");
      await bob.goOnline();
      await drained(bob);
      expect(bob.connector.couldntSave.map((u) => u.reason)).toEqual(["rejected:not_found", "rejected:not_found"]);
      await until(async () => (await bob.count("page")) === 0 && (await bob.count("workspace")) === 0, "ws-a to leave bob's device", 20_000);
      expect((await pgPage("a-1")).title).toBe("Page a-1");
    });

    it("removes a guest's pages from the device when the share goes", async () => {
      await addMember(db, "ws-a", "gina", "guest");
      await share(pool, "ws-a", "a-0", "gina", "edit");
      const gina = await device("gina");
      await until(async () => (await gina.count("guest_page")) === 10, "gina's 10 pages", 20_000);
      await share(pool, "ws-a", "a-0", "gina", null);
      await until(async () => (await gina.count("guest_page")) === 0, "gina's pages to go", 20_000);
    });
  });

  describe("edge cases", () => {
    it("retries a lost response more than once without duplicating effects", async () => {
      const alice = await device("alice");
      await until(async () => (await alice.count("page")) === 15, "alice's pages", 20_000);
      drop.set("alice", 3);
      await alice.update("a-5", { title: "Third time" });
      await drained(alice);
      expect(uploads.map((u) => u.results[0]!.status)).toEqual(["applied", "duplicate", "duplicate", "duplicate"]);
      expect((await pgPage("a-5")).title).toBe("Third time");
    });

    it("lets a guest edit and create through their own guest_page rows", async () => {
      await addMember(db, "ws-a", "gina", "guest");
      await share(pool, "ws-a", "a-0", "gina", "edit");
      const gina = await device("gina");
      await until(async () => (await gina.count("guest_page")) === 10, "gina's pages", 20_000);
      const meta = () => JSON.stringify({ opId: crypto.randomUUID(), createdAt: Date.now() });
      await gina.db.execute("UPDATE guest_page SET title = 'Renamed by a guest', _metadata = ? WHERE id = 'gina:a-3'", [meta()]);
      await gina.db.execute(
        "INSERT INTO guest_page (id, workspace_id, parent_id, title, sort_key, _metadata) VALUES ('gina:n-1', 'ws-a', 'a-3', 'Made by a guest', 'a', ?)",
        [meta()],
      );
      await drained(gina);
      expect(uploads.flatMap((u) => u.results.map((r) => r.status))).toEqual(["applied", "applied"]);
      expect(await pgPage("a-3")).toEqual({ title: "Renamed by a guest", parent_id: "a-0" });
      expect(await pgPage("n-1")).toEqual({ title: "Made by a guest", parent_id: "a-3" });
      await until(async () => (await gina.count("guest_page")) === 11, "the new page in gina's guest_page", 20_000);
    });
  });
});

import { BODY } from "@workspace/editor";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as Y from "yjs";
import { closeCode, PageSocket, type PageHandle } from "./client.ts";
import { addParagraph, bodyText, history, newPage, pageRow, sleep, storedText, token, until } from "./harness.ts";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET, issueToken } from "@workspace/tokens";
import { startPageServer, type PageServer, type ServerOptions } from "./server.ts";
import { acquire, append, createBody, load, logLength } from "./store.ts";
import { paragraph } from "./testkit.ts";

const db = await testDatabase();
const pool = db.pool;
let servers: PageServer[] = [];
let sockets: PageSocket[] = [];

afterAll(() => db.drop());
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) await s.stop(200);
  vi.restoreAllMocks();
});

async function start(opts: Partial<ServerOptions> = {}) {
  const server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: () => "edit", selfCheckEvery: 1, retryBaseMs: 5, ...opts });
  servers.push(server);
  return server;
}

function openPage(server: PageServer, id: string, user = "alice", doc?: Y.Doc): PageHandle {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  return socket.open(id, token(user), doc);
}

async function ready(server: PageServer, id: string, user = "alice", doc?: Y.Doc) {
  const handle = openPage(server, id, user, doc);
  await until(() => handle.status === "open", `${id} to open`);
  return handle;
}

describe("page server", () => {
  describe("positive", () => {
    it("syncs an edit to another client, stores it, and keeps it across a restart", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      const b = await ready(server, id, "bob");
      addParagraph(a.doc, "shared");
      await until(() => bodyText(b.doc).includes("shared"), "the edit on the other client");
      await until(() => a.saved, "the edit to be saved");
      expect(await storedText(pool, id)).toContain("shared");
      await server.stop();
      servers = [];
      const again = await start();
      const c = await ready(again, id, "carol");
      expect(bodyText(c.doc)).toContain("shared");
    });

    it("reports saved only after the row is in Postgres", async () => {
      const id = await newPage(pool);
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const server = await start({ appendRow: async (...args) => (await held, append(...args)) });
      const a = await ready(server, id);
      const b = await ready(server, id, "bob");
      addParagraph(a.doc, "held");
      await until(() => bodyText(b.doc).includes("held"), "the broadcast");
      await until(() => !a.provider.hasUnsyncedChanges, "Hocuspocus's own acknowledgement");
      expect(a.saved).toBe(false);
      expect(await storedText(pool, id)).not.toContain("held");
      release();
      await until(() => a.saved, "the persisted acknowledgement");
      expect(await storedText(pool, id)).toContain("held");
    });

    it("compacts after N rows", async () => {
      const id = await newPage(pool);
      const server = await start({ compactEvery: 3 });
      const a = await ready(server, id);
      for (let i = 0; i < 4; i++) {
        addParagraph(a.doc, `n${i}`);
        await until(() => a.saved, "save");
      }
      await until(() => server.metrics.compactions >= 1, "compaction");
      await until(async () => (await logLength(pool, id)) <= 1, "the log to shrink");
      expect(await storedText(pool, id)).toContain("n3");
    });

    it("compacts after the page goes idle", async () => {
      const id = await newPage(pool);
      const server = await start({ idleMs: 30 });
      const a = await ready(server, id);
      addParagraph(a.doc, "idle");
      await until(() => a.saved, "save");
      await until(async () => (await logLength(pool, id)) === 0, "idle compaction");
      expect(await storedText(pool, id)).toContain("idle");
      expect(await history(pool, id)).toHaveLength(1);
    });

    it("compacts after the page goes idle even when its row lands after the idle delay", async () => {
      const id = await newPage(pool);
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      // The insert is held well past the 20 ms idle delay, as a loaded machine or a retrying writer would.
      const server = await start({ idleMs: 20, appendRow: async (...args) => (await held, append(...args)) });
      const a = await ready(server, id);
      addParagraph(a.doc, "late");
      await sleep(120);
      expect(await logLength(pool, id)).toBe(0);
      release();
      await until(() => a.saved, "save");
      await until(() => server.metrics.compactions >= 1, "idle compaction after the late row");
      await until(async () => (await logLength(pool, id)) === 0, "the log to empty");
      expect(await storedText(pool, id)).toContain("late");
    });

    it("compacts and unloads when the last client leaves", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      addParagraph(a.doc, "bye");
      await until(() => a.saved, "save");
      expect(await logLength(pool, id)).toBeGreaterThan(0);
      a.close();
      await until(() => server.page(id) === undefined, "unload");
      expect(await logLength(pool, id)).toBe(0);
      expect(await storedText(pool, id)).toContain("bye");
    });

    it("applies a valid server-side edit through the gate", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      server.serverEdit(id, (body) => body.insert(0, [paragraph("from-server")]));
      await until(() => bodyText(a.doc).includes("from-server"), "the server edit");
      await until(async () => (await storedText(pool, id)).includes("from-server"), "it to be stored");
    });
  });

  describe("positive, for a monitor", () => {
    it("answers the health check with its state alone, and takes page connections after (decision 0137)", async () => {
      const server = await start();
      const http = server.url.replace(/^ws:/, "http:");
      const unhandled: unknown[] = [];
      const onUnhandled = (error: unknown) => void unhandled.push(error);
      process.on("unhandledRejection", onUnhandled);
      onTestFinished(() => void process.off("unhandledRejection", onUnhandled));
      const res = await fetch(`${http}/sync/health?from=monitor`);
      expect([res.status, await res.json()]).toEqual([200, { ok: true, database: "up" }]);
      expect(["content-type", "cache-control", "x-content-type-options"].map((h) => res.headers.get(h))).toEqual(["application/json; charset=utf-8", "no-store", "nosniff"]);
      const head = await fetch(`${http}/sync/health`, { method: "HEAD" });
      expect([head.status, await head.text()]).toEqual([200, ""]);
      expect((await fetch(`${http}/sync/health`, { method: "POST" })).status).toBe(400);
      await ready(server, await newPage(pool));
      expect(unhandled).toEqual([]);
    });
  });

  describe("negative", () => {
    it("answers a plain HTTP request with 400 and a typed text of its own, not the library's welcome (M7 PR 6d)", async () => {
      const server = await start();
      const http = server.url.replace(/^ws:/, "http:");
      // Hocuspocus answers too unless the hook says the answer is sent, which throws where nothing catches it.
      const unhandled: unknown[] = [];
      const onUnhandled = (error: unknown) => void unhandled.push(error);
      process.on("unhandledRejection", onUnhandled);
      onTestFinished(() => void process.off("unhandledRejection", onUnhandled));
      for (const [method, path] of [["GET", "/"], ["GET", "/sync"], ["POST", "/anything"], ["HEAD", "/"]] as const) {
        const res = await fetch(`${http}${path}`, { method });
        expect(res.status, `${method} ${path}`).toBe(400);
        expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        const text = await res.text();
        expect(text).not.toMatch(/hocuspocus/i);
        if (method !== "HEAD") expect(text).toContain("WebSocket");
      }
      // The server still takes page connections afterwards.
      const id = await newPage(pool);
      await ready(server, id);
      expect(unhandled).toEqual([]);
    });

    it("says it's down, and goes on serving, when its database doesn't answer the health check (decision 0137)", async () => {
      const down = Object.assign(Object.create(pool), { query: (...args: unknown[]) => (args[0] === "SELECT 1" ? Promise.reject(new Error("no database")) : (pool.query as (...a: unknown[]) => unknown).apply(pool, args)) }) as typeof pool;
      const server = await start({ pool: down });
      const http = server.url.replace(/^ws:/, "http:");
      const res = await fetch(`${http}/sync/health`);
      expect([res.status, await res.json()]).toEqual([503, { ok: false, database: "down" }]);
      expect((await fetch(`${http}/sync`)).status).toBe(400);
    });

    it("doesn't compact an idle page that has no new rows", async () => {
      const id = await newPage(pool);
      const server = await start({ idleMs: 10 });
      await ready(server, id);
      await sleep(150);
      expect(server.metrics.compactions).toBe(0);
      expect(await history(pool, id)).toHaveLength(0);
    });

    it("compacts a page released while its write was pending exactly once, on unload", async () => {
      const id = await newPage(pool);
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const server = await start({ idleMs: 10, appendRow: async (...args) => (await held, append(...args)) });
      const a = await ready(server, id);
      addParagraph(a.doc, "leaving");
      await sleep(60);
      a.close();
      release();
      await until(() => server.page(id) === undefined, "unload");
      // Unloading compacts once; the idle timer that waited on the held write must not add another.
      const compactions = server.metrics.compactions;
      await sleep(100);
      expect(server.metrics.compactions).toBe(compactions);
      expect(compactions).toBeLessThanOrEqual(1);
      expect(await storedText(pool, id)).toContain("leaving");
    });

    it("rejects an invalid update: not applied, not broadcast, not stored", async () => {
      const id = await newPage(pool);
      const server = await start();
      const bad = await ready(server, id);
      const good = await ready(server, id, "bob");
      const before = bodyText(good.doc);
      bad.doc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("script")]);
      await until(() => bad.status === "rejected", "the rejection");
      expect(closeCode(bad.reason ?? "")).toBe(4422);
      addParagraph(good.doc, "still-works");
      await until(() => good.saved && bodyText(good.doc).includes("still-works"), "the other client");
      expect(bodyText(good.doc).replace(/<paragraph id="still-works">.*?<\/paragraph>/, "")).toBe(before);
      expect(await storedText(pool, id)).not.toContain("script");
      expect(server.metrics.rejected).toBe(1);
    });

    it("opens only the page a page-limited token names", async () => {
      const [mine, other] = [await newPage(pool), await newPage(pool)];
      const server = await start({ access: () => "edit" });
      const limited = issueToken({ sub: "importer", name: "Import" }, { secret: DEV_SECRET, page: mine });
      const socket = new PageSocket(server.url);
      sockets.push(socket);
      const refused = socket.open(other, limited);
      await until(() => refused.status === "denied", "the refusal");
      expect(refused.reason).toBe("4403 token is for another page");
      expect(bodyText(refused.doc)).toBe("");
      const opened = socket.open(mine, limited);
      await until(() => opened.status === "open", "the page it names");
    });

    it("denies a forged token, an expired token and a user without access", async () => {
      const id = await newPage(pool);
      const server = await start({ access: ({ userId: u }) => (u === "alice" ? "edit" : "none") });
      for (const t of [token("alice", 600, { secret: "w".repeat(40) }), token("alice", 600, { now: Date.now() - 3_600_000 }), token("mallory")]) {
        const socket = new PageSocket(server.url);
        sockets.push(socket);
        const h = socket.open(id, t);
        await until(() => h.status === "denied", "denial");
        expect(bodyText(h.doc)).toBe("");
      }
    });

    it("doesn't serve a page with no stored body as an empty page", async () => {
      const server = await start();
      const h = openPage(server, "page-that-does-not-exist");
      await sleep(250);
      expect(h.status).not.toBe("open");
      expect(server.page("page-that-does-not-exist")).toBeUndefined();
      await expect(load(pool, "page-that-does-not-exist")).rejects.toThrow("no body");
    });

    it("refuses a page whose stored bytes can't be decoded, leaving them untouched", async () => {
      const id = `page-corrupt-${Date.now()}`;
      const garbage = new Uint8Array([1, 2, 3, 250, 251]);
      await pageRow(pool, id);
      await createBody(pool, id, garbage);
      const server = await start();
      const h = openPage(server, id);
      await sleep(250);
      expect(h.status).not.toBe("open");
      expect(server.page(id)).toBeUndefined();
      expect((await load(pool, id)).snapshot).toEqual(garbage);
    });

    it("keeps edits unsaved while the database fails, then stores them", async () => {
      const id = await newPage(pool);
      let failing = true;
      const server = await start({ appendRow: async (...args) => { if (failing) throw new Error("database down"); return append(...args); } });
      const a = await ready(server, id);
      addParagraph(a.doc, "survives-outage");
      await until(() => server.metrics.writeErrors >= 2, "failed writes");
      expect(a.saved).toBe(false);
      failing = false;
      await until(() => a.saved, "the save after recovery");
      expect(await storedText(pool, id)).toContain("survives-outage");
    });

    it("doesn't apply or store a viewer's edit, and a viewer's delete can't free an id", async () => {
      const id = await newPage(pool);
      const server = await start({ access: ({ userId: u }) => (u === "viewer" ? "view" : "edit") });
      const editor = await ready(server, id);
      addParagraph(editor.doc, "protected");
      await until(() => editor.saved, "save");
      const viewer = await ready(server, id, "viewer");
      await until(() => bodyText(viewer.doc).includes("protected"), "viewer sync");
      viewer.doc.getXmlFragment(BODY).delete(0, 1);
      addParagraph(viewer.doc, "viewer-edit");
      // The gate refuses it and closes the connection, besides Hocuspocus dropping it.
      await until(() => viewer.status === "rejected", "the viewer's rejection");
      expect(viewer.reason).toMatch(/^4\d{3} view only/);
      expect(server.metrics.rejected).toBe(1);
      expect(await storedText(pool, id)).toContain("protected");
      expect(await storedText(pool, id)).not.toContain("viewer-edit");
      expect(server.page(id)!.gate.inSync()).toBe(true);
      // The id is still in use, so an editor can't reuse it.
      addParagraph(editor.doc, "protected");
      await until(() => editor.status === "rejected", "the duplicate-id rejection");
    });

    it("lets a viewer reconnect with a copy that holds nothing new, and refuses one that does", async () => {
      const id = await newPage(pool);
      const server = await start({ access: ({ userId: u }) => (u === "alice" ? "edit" : "view") });
      const editor = await ready(server, id);
      addParagraph(editor.doc, "shared");
      await until(() => editor.saved, "save");
      // A viewer's cached copy equal to the page: its handshake repeats what the page holds, so it stays open.
      const cached = new Y.Doc();
      Y.applyUpdate(cached, Y.encodeStateAsUpdate(server.page(id)!.document));
      const same = await ready(server, id, "viewer", cached);
      await sleep(100);
      expect(same.status).toBe("open");
      // A copy with an edit the page never saw is refused at the handshake.
      const stale = new Y.Doc();
      Y.applyUpdate(stale, Y.encodeStateAsUpdate(server.page(id)!.document));
      addParagraph(stale, "offline-viewer-edit");
      const refused = openPage(server, id, "viewer2", stale);
      await until(() => refused.status === "rejected", "the stale copy's rejection");
      expect(await storedText(pool, id)).not.toContain("offline-viewer-edit");
      expect(bodyText(editor.doc)).not.toContain("offline-viewer-edit");
    });

    it("revoking access closes the connection, purges the local copy and refuses reconnects", async () => {
      const id = await newPage(pool);
      let allowed = true;
      const server = await start({ access: () => (allowed ? "edit" : "none") });
      const a = await ready(server, id);
      allowed = false;
      expect(server.revoke("alice", id)).toBe(1);
      await until(() => a.status === "revoked", "revocation");
      expect(a.purged).toBe(true);
      expect(a.doc.isDestroyed).toBe(true);
      expect(server.revoke("alice", id)).toBe(0);
      const again = openPage(server, id);
      await until(() => again.status === "denied", "denial after revocation");
    });

    it("closes a viewer at token expiry even if it never sends anything", async () => {
      const id = await newPage(pool);
      const server = await start({ access: () => "view" });
      const socket = new PageSocket(server.url);
      sockets.push(socket);
      // Three seconds, not one: on a loaded CI runner a one-second token could expire before the page opened.
      const h = socket.open(id, token("alice", 3));
      await until(() => h.status === "open", "open");
      await until(() => h.status === "expired", "expiry", 8_000);
    });

    it("rate-limits repeated rejections, then lets the user back in", async () => {
      const id = await newPage(pool);
      let now = Date.now();
      const server = await start({ now: () => now, rejectLimit: { max: 2, windowMs: 60_000, blockMs: 1_000 } });
      for (let i = 0; i < 2; i++) {
        const h = await ready(server, id);
        h.doc.getXmlFragment(BODY).insert(0, [new Y.XmlElement("script")]);
        await until(() => h.status === "rejected", "rejection");
      }
      const blocked = openPage(server, id);
      await until(() => blocked.status === "blocked", "the block");
      const other = await ready(server, id, "bob");
      expect(other.status).toBe("open");
      now += 2_000;
      const back = await ready(server, id);
      expect(back.status).toBe("open");
    });

    it("keeps someone sending too many edits out of the page a while, keeping what their device has; others still write", async () => {
      const id = await newPage(pool);
      let now = Date.now();
      const server = await start({ now: () => now, writeLimit: { bytes: 1_000_000, updates: 5, windowMs: 60_000, blockMs: 1_000 } });
      const h = await ready(server, id);
      for (let i = 0; i < 6; i++) addParagraph(h.doc, `fast-${i}`);
      await until(() => h.status === "blocked", "the block");
      expect(h.reason).toMatch(/^4429 too many edits to this page/);
      // The device's copy is kept, the edit past the limit too: it isn't purged as for lost access.
      expect(bodyText(h.doc)).toContain("fast-5");
      expect(h.reason).toMatch(/try again in a few minutes$/);
      expect((await ready(server, id, "bob")).status).toBe("open");
      const again = openPage(server, id);
      await until(() => again.status === "blocked", "still kept out");
      // Back once the block and the window are both over.
      now += 61_000;
      expect((await ready(server, id)).status).toBe("open");
    });

    it("counts bytes as well as edits", async () => {
      const id = await newPage(pool);
      const server = await start({ writeLimit: { bytes: 2_000, updates: 1_000, windowMs: 60_000, blockMs: 60_000 } });
      const h = await ready(server, id);
      addParagraph(h.doc, "x".repeat(3_000));
      await until(() => h.status === "blocked", "the block");
      // Refused before the gate: the page never had it.
      const other = await ready(server, id, "bob");
      expect(bodyText(other.doc)).not.toContain("xxxx");
    });

    it("closes all of someone's connections to the page when one goes past the limit, and keeps them out", async () => {
      const id = await newPage(pool);
      const server = await start({ writeLimit: { bytes: 1_000_000, updates: 8, windowMs: 60_000, blockMs: 60_000 } });
      const tabs = [await ready(server, id), await ready(server, id), await ready(server, id)];
      for (let i = 0; i < 10; i++) addParagraph(tabs[0]!.doc, `flood-${i}`);
      await until(() => tabs.every((t) => t.status === "blocked"), "every tab to be kept out");
      const elsewhere = await ready(server, id, "bob");
      expect(bodyText(elsewhere.doc)).not.toContain("flood-9");
    });

    it("keeps counting writes still in the window after someone's connections close, however the closes fall", async () => {
      const id = await newPage(pool);
      const windowMs = 2_000;
      const server = await start({ writeLimit: { bytes: 5_000, updates: 1_000, windowMs, blockMs: 60_000 }, rejectLimit: { max: 3, windowMs, blockMs: 60_000 } });
      const change = async (label: string) => {
        const h = await ready(server, id);
        addParagraph(h.doc, label.repeat(1_000));
        await until(() => h.saved || h.status === "blocked", `change ${label}`);
        const status = h.status;
        h.close();
        return status;
      };
      const t0 = Date.now();
      const at = (ms: number) => sleep(Math.max(0, t0 + ms - Date.now()));
      expect(await change("a")).toBe("open");
      await at(1_200);
      expect(await change("b")).toBe("open");
      // The first close's look comes at about 2 s, while b is still in the window.
      await at(2_300);
      expect(await change("c")).toBe("open");
      // b, c and d: past the limit.
      expect(await change("d")).toBe("blocked");
    }, 15_000);

    it("doesn't start a new window when someone reconnects past the limit", async () => {
      const id = await newPage(pool);
      let now = Date.now();
      const server = await start({ now: () => now, writeLimit: { bytes: 1_000_000, updates: 6, windowMs: 60_000, blockMs: 1_000 } });
      const first = await ready(server, id);
      for (let i = 0; i < 8; i++) addParagraph(first.doc, `one-${i}`);
      await until(() => first.status === "blocked", "the block");
      // The block is over, but the window isn't: a new connection's first edits go past the limit at once.
      now += 2_000;
      const second = openPage(server, id);
      addParagraph(second.doc, "two");
      await until(() => second.status === "blocked", "kept out again");
      expect(second.reason).toMatch(/^4429 /);
    });

    it("closes a page that's full with its own code, which the device takes as too large", async () => {
      const id = await newPage(pool);
      const server = await start({ gate: { maxPageBytes: 400 } });
      const h = await ready(server, id);
      addParagraph(h.doc, "y".repeat(1_000));
      await until(() => h.status === "too-large", "the refusal");
      expect(h.reason).toMatch(/^4413 page larger than 400 bytes/);
      expect(server.metrics.rejected).toBe(1);
    });

    it("refuses an invalid server-side edit, and one on a page that isn't loaded", async () => {
      const id = await newPage(pool);
      const server = await start();
      await ready(server, id);
      expect(() => server.serverEdit(id, (body) => body.insert(0, [new Y.XmlElement("script")]))).toThrow(/unknown node type/);
      expect(() => server.serverEdit("not-loaded", () => {})).toThrow(/isn't loaded/);
      expect(await storedText(pool, id)).not.toContain("script");
    });
  });

  describe("edge cases", () => {
    it("compacts once, not once per idle period, when a write is held across several", async () => {
      const id = await newPage(pool);
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const server = await start({ idleMs: 10, appendRow: async (...args) => (await held, append(...args)) });
      const a = await ready(server, id);
      addParagraph(a.doc, "held long");
      await sleep(100);
      expect(server.metrics.compactions).toBe(0);
      release();
      await until(() => server.metrics.compactions >= 1, "idle compaction");
      await sleep(100);
      expect(server.metrics.compactions).toBe(1);
      expect(await logLength(pool, id)).toBe(0);
    });

    it("repairs an invalid stored page, keeps the original in history, and doesn't repair twice", async () => {
      const id = await newPage(pool);
      const epoch = await acquire(pool, id);
      const stored = new Y.Doc();
      Y.applyUpdate(stored, (await load(pool, id)).snapshot);
      const updates: Uint8Array[] = [];
      stored.on("update", (u: Uint8Array) => updates.push(u));
      stored.getXmlFragment(BODY).insert(0, [new Y.XmlElement("script")]);
      await append(pool, id, epoch, updates[0]!);
      const server = await start();
      const a = await ready(server, id);
      expect(server.metrics.repairs).toBe(1);
      expect(bodyText(a.doc)).not.toContain("script");
      await until(async () => !(await storedText(pool, id)).includes("script"), "the repair to be stored");
      const [entry] = (await history(pool, id)).filter((h) => h.kind === "repair");
      const original = new Y.Doc();
      Y.applyUpdate(original, entry!.snapshot);
      expect(bodyText(original)).toContain("script");
      await server.stop();
      servers = [];
      const again = await start();
      await ready(again, id);
      expect(again.metrics.repairs).toBe(0);
    });

    it("a fenced server stops writing, and its client's edit reaches the new holder", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      await acquire(pool, id); // another process took the page
      addParagraph(a.doc, "carried-over");
      await until(() => server.metrics.fenced === 1, "fencing");
      await until(() => a.resyncs >= 1, "the client's resync");
      await until(() => a.saved, "the edit to be saved after the move");
      expect(await storedText(pool, id)).toContain("carried-over");
    });

    it("cancels an unload while writes are pending, then completes it once they drain", async () => {
      const id = await newPage(pool);
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const server = await start({ appendRow: async (...args) => (await held, append(...args)) });
      const a = await ready(server, id);
      addParagraph(a.doc, "pending-at-unload");
      await until(() => server.page(id)!.writer.pending, "a pending write");
      await until(() => !a.provider.hasUnsyncedChanges, "the update to arrive");
      a.close();
      await sleep(100);
      expect(server.page(id)).toBeDefined();
      release();
      await until(() => server.page(id) === undefined, "the unload");
      expect(await storedText(pool, id)).toContain("pending-at-unload");
    });

    it("loses nothing when a client reconnects straight after the last one left", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      addParagraph(a.doc, "first");
      await until(() => a.saved, "save");
      a.close();
      const b = await ready(server, id, "bob");
      expect(bodyText(b.doc)).toContain("first");
      addParagraph(b.doc, "second");
      await until(() => b.saved, "save");
      const text = await storedText(pool, id);
      expect(text).toContain("first");
      expect(text).toContain("second");
    });

    it("doesn't report a delete-only edit as saved before it's written", async () => {
      const id = await newPage(pool);
      let release = () => {};
      let held: Promise<void> = Promise.resolve();
      const server = await start({ appendRow: async (...args) => (await held, append(...args)) });
      const a = await ready(server, id);
      held = new Promise<void>((r) => (release = r));
      const removed = (a.doc.getXmlFragment(BODY).get(0) as Y.XmlElement).getAttribute("id") as string;
      a.doc.getXmlFragment(BODY).delete(0, 1);
      await until(() => !a.provider.hasUnsyncedChanges, "the acknowledgement");
      expect(a.saved).toBe(false);
      expect(await storedText(pool, id)).toContain(removed);
      release();
      await until(() => a.saved, "the delete to be saved");
      expect(await storedText(pool, id)).not.toContain(`id="${removed}"`);
    });

    it("gives one accepted update exactly one broadcast and one row", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      const b = await ready(server, id, "bob");
      const rowsBefore = server.page(id)!.writer.rows;
      let received = 0;
      b.doc.on("update", () => received++);
      addParagraph(a.doc, "once");
      await until(() => a.saved && bodyText(b.doc).includes("once"), "delivery");
      await sleep(50);
      expect(received).toBe(1);
      expect(server.page(id)!.writer.rows - rowsBefore).toBe(1);
    });

    it("an extension that throws in beforeSync leaves the page and shadow unchanged", async () => {
      const id = await newPage(pool);
      const server = await start({
        extensions: [{ beforeSync: async ({ type, payload }) => {
          if (type === 2 && Buffer.from(payload).includes("refuse-me")) throw { code: 4000, reason: "4000 refused by extension" };
        } }],
      });
      const a = await ready(server, id);
      await ready(server, id, "bob"); // keeps the page loaded after a's connection closes
      const before = bodyText(server.page(id)!.document);
      addParagraph(a.doc, "refuse-me");
      await until(() => server.page(id)!.document.getConnectionsCount() === 1, "the close");
      expect(bodyText(server.page(id)!.document)).toBe(before);
      expect(server.page(id)!.gate.inSync()).toBe(true);
    });

    it("recovers an update whose history the server lacks through a resync, without calling it saved early", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      addParagraph(a.doc, "never-sent", a.provider); // the provider ignores its own origin, so this isn't sent
      addParagraph(a.doc, "depends-on-it");
      await until(() => a.resyncs >= 1, "the resync");
      expect(a.saved).toBe(false);
      addParagraph(a.doc, "typed-during-resync");
      await until(() => a.saved, "save after the resync");
      const text = await storedText(pool, id);
      for (const e of ["never-sent", "depends-on-it", "typed-during-resync"]) expect(text).toContain(e);
      // Once the server has taken the client's state, the next resync starts from the short delay again.
      expect((a as unknown as { backoffMs: number }).backoffMs).toBe(0);
      expect(server.page(id)!.document.store.pendingStructs).toBeNull();
    });

    it("a client withholding history can't damage the page for anyone else", async () => {
      const id = await newPage(pool);
      const server = await start();
      const good = await ready(server, id);
      const hostile = await ready(server, id, "mallory");
      const send = hostile.provider.boundDocumentUpdateHandler;
      hostile.doc.off("update", send);
      addParagraph(hostile.doc, "withheld");
      hostile.doc.on("update", send);
      addParagraph(hostile.doc, "depends");
      await until(() => server.metrics.resyncs >= 1, "the refusal");
      expect(server.page(id)!.document.store.pendingStructs).toBeNull();
      addParagraph(good.doc, "innocent");
      await until(() => good.saved, "the innocent edit to save");
      expect(good.resyncs).toBe(0);
      hostile.close();
      good.close();
      await until(() => server.page(id) === undefined, "unload and compaction");
      const reopened = await ready(server, id, "bob");
      expect(bodyText(reopened.doc)).toContain("innocent");
    });

    it("rate-limits a client that keeps forcing resyncs", async () => {
      const id = await newPage(pool);
      const server = await start({ rejectLimit: { max: 1, windowMs: 60_000, blockMs: 60_000 } });
      for (let i = 0; i < 10; i++) {
        const h = await ready(server, id, "mallory");
        const send = h.provider.boundDocumentUpdateHandler;
        h.doc.off("update", send);
        addParagraph(h.doc, `withheld-${i}`);
        h.doc.on("update", send);
        addParagraph(h.doc, `depends-${i}`);
        await until(() => server.metrics.resyncs >= i + 1, "the refusal");
        h.close();
      }
      const blocked = openPage(server, id, "mallory");
      await until(() => blocked.status === "blocked", "the block");
    }, 15_000);

    it("a revocation during page load stops the content from being sent", async () => {
      const id = await newPage(pool);
      let allowed = true;
      let loading = () => {};
      const started = new Promise<void>((r) => (loading = r));
      const server = await start({
        access: () => (allowed ? "edit" : "none"),
        extensions: [{ onLoadDocument: async () => { loading(); await sleep(150); } }],
      });
      const h = openPage(server, id, "bob");
      await started;
      allowed = false;
      expect(server.revoke("bob", id)).toBe(0);
      await until(() => h.status === "revoked", "the revocation to reach the client");
      expect(h.purged).toBe(true);
      expect(h.doc.isDestroyed).toBe(true);
    });

    it("stops writing when the page is deleted, closes clients, and unloads", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      await pool.query("DELETE FROM page_bodies.page_body WHERE page_id = $1", [id]);
      addParagraph(a.doc, "after-delete");
      await until(() => a.status === "revoked", "the client to be closed");
      expect(a.purged).toBe(true);
      await until(() => server.page(id) === undefined, "unload");
      expect(server.metrics.writeErrors).toBe(0);
    });

    it("purges a client whose access was removed while it was disconnected", async () => {
      const id = await newPage(pool);
      const first = await start();
      const port = first.port;
      const a = await ready(first, id);
      addParagraph(a.doc, "secret");
      await until(() => a.saved, "save");
      await first.stop();
      servers = [];
      await start({ port, access: () => "none" });
      await until(() => a.status === "revoked", "the purge", 8_000);
      expect(a.purged).toBe(true);
      expect(a.doc.isDestroyed).toBe(true);
    }, 12_000);

    it("refuses a stored page far too deep to repair, with an alert, leaving its data alone", async () => {
      const id = `page-deep-${Date.now()}`;
      const deep = new Y.Doc();
      deep.transact(() => {
        let current = new Y.XmlElement("quote");
        deep.getXmlFragment(BODY).insert(0, [current]);
        for (let i = 0; i < 30_000; i++) {
          const next = new Y.XmlElement("quote");
          current.insert(0, [next]);
          current = next;
        }
      });
      const bytes = Y.encodeStateAsUpdate(deep);
      await pageRow(pool, id);
      await createBody(pool, id, bytes);
      const server = await start();
      const h = openPage(server, id);
      await until(() => vi.mocked(console.error).mock.calls.some((c) => String(c[0]).includes("can't be repaired")), "the alert");
      expect(h.status).not.toBe("open");
      expect(server.page(id)).toBeUndefined();
      expect((await load(pool, id)).snapshot).toEqual(bytes);
    });

    it("a connection revoked during load, that never asks to sync, receives no later edits", async () => {
      const id = await newPage(pool);
      let release = () => {};
      const gate = new Promise<void>((r) => (release = r));
      let loading = () => {};
      const started = new Promise<void>((r) => (loading = r));
      const server = await start({ extensions: [{ onLoadDocument: async () => { loading(); await gate; } }] });
      const socket = new PageSocket(server.url);
      sockets.push(socket);
      const bob = socket.open(id, token("bob"));
      bob.provider.startSync = () => {}; // a hostile client: it authenticates but never sends SyncStep1
      await started;
      server.revoke("bob", id);
      release();
      await until(() => bob.status === "revoked", "the close");
      const alice = await ready(server, id);
      // On the server, the only connection left on the broadcast list is alice's.
      expect(server.page(id)!.document.getConnectionsCount()).toBe(1);
      addParagraph(alice.doc, "after-revocation");
      await until(() => alice.saved, "save");
      expect(server.page(id)!.document.getConnectionsCount()).toBe(1);
    });

    it("keeps unsaved edits and retries when a page load fails, then stores them", async () => {
      const id = await newPage(pool);
      let failures = 0;
      const first = await start();
      const port = first.port;
      const a = await ready(first, id);
      await first.stop();
      servers = [];
      addParagraph(a.doc, "typed-while-down");
      await start({
        port,
        extensions: [{ onLoadDocument: async () => {
          if (failures++ < 2) throw new Error("database hiccup");
        } }],
      });
      await until(() => a.saved, "the retry to succeed", 8_000);
      expect(failures).toBeGreaterThanOrEqual(3);
      expect(a.purged).toBe(false);
      expect(await storedText(pool, id)).toContain("typed-while-down");
    }, 12_000);

    it("purges a cached copy when reopening a page the user no longer has access to", async () => {
      const id = await newPage(pool);
      const server = await start({ access: () => "none" });
      const cached = new Y.Doc();
      addParagraph(cached, "cached-secret");
      const h = openPage(server, id, "alice", cached);
      await until(() => h.status === "revoked", "the purge");
      expect(h.purged).toBe(true);
      expect(cached.isDestroyed).toBe(true);
    });

    it("keeps local content when refused for a reason that isn't about access", async () => {
      const id = await newPage(pool);
      const server = await start();
      const socket = new PageSocket(server.url);
      sockets.push(socket);
      const cached = new Y.Doc();
      addParagraph(cached, "my-unsaved-work");
      const h = socket.open(id, token("alice", 600, { secret: "s".repeat(40) }), cached);
      await until(() => h.status === "denied", "the denial");
      expect(h.purged).toBe(false);
      expect(bodyText(cached)).toContain("my-unsaved-work");
    });

    it("backs off when the server keeps refusing a client's state", async () => {
      const id = await newPage(pool);
      const server = await start();
      const cached = new Y.Doc();
      const source = new Y.Doc();
      const updates: Uint8Array[] = [];
      source.on("update", (u: Uint8Array) => updates.push(u));
      addParagraph(source, "lost");
      addParagraph(source, "depends-on-lost");
      Y.applyUpdate(cached, updates[1]!); // leaves unresolvable pending content in the client's document
      const h = openPage(server, id, "alice", cached);
      await sleep(1_500);
      expect(h.resyncs).toBeGreaterThan(1);
      expect(h.resyncs).toBeLessThanOrEqual(8);
    });

    it("rebuilds a shadow that drifted, on the next message", async () => {
      const id = await newPage(pool);
      const server = await start();
      const a = await ready(server, id);
      server.page(id)!.document.getXmlFragment(BODY).delete(0, 1);
      addParagraph(a.doc, "after-drift");
      await until(() => server.metrics.shadowRebuilds >= 1, "the self-check");
      expect(server.page(id)!.gate.inSync()).toBe(true);
    });

    it("fails closed if a document has no gate", async () => {
      const server = await start();
      const hook = server.server.hocuspocus.configuration.beforeSync as (p: unknown) => Promise<void>;
      await expect(hook({ type: 2, payload: new Uint8Array([0, 0]), document: new Y.Doc(), documentName: "x", connection: {}, context: {} })).rejects.toMatchObject({ code: 4422 });
      await expect(hook({ type: 0, payload: new Uint8Array(), document: new Y.Doc(), documentName: "x", connection: {}, context: {} })).resolves.toBeUndefined();
    });
  });
});

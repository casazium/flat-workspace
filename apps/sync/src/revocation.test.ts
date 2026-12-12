import { ACCESS_CHANNEL, notifyAccess } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { memberAccess } from "./access.ts";
import { closeCode, PageSocket, type PageHandle } from "./client.ts";
import { addParagraph, memberRow, pageRow, sleep, storedText, token, until } from "./harness.ts";
import { LEVEL_CHANGED, REVOKED, startPageServer, type Access, type PageServer, type ServerOptions } from "./server.ts";

/**
 * Access changes reach open connections (docs/design/m2-sync.md, "Page bodies", revocation; M2 PR 6b): apps/server
 * sends a notice, and apps/sync checks the connections it names again. Access gone closes with 4403 and purges the
 * client; a move between view and edit closes with 4430, and the client reopens at the new level.
 */

const db = await testDatabase();
const pool = db.pool;
let n = 0;
const newId = (prefix: string) => `${prefix}_${process.pid}_${++n}`;

const servers: PageServer[] = [];
const sockets: PageSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const s of servers.splice(0)) await s.stop();
});
afterAll(() => db.drop());

async function serve(options: Partial<ServerOptions> = {}): Promise<PageServer> {
  const server = await startPageServer({ address: "127.0.0.1", pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5, listenRetryMs: 50, ...options });
  servers.push(server);
  return server;
}
function open(server: PageServer, id: string, user: string): PageHandle {
  const socket = new PageSocket(server.url);
  sockets.push(socket);
  return socket.open(id, token(user));
}
async function opened(server: PageServer, id: string, user: string): Promise<PageHandle> {
  const h = open(server, id, user);
  await until(() => h.status === "open", `${user} opens ${id}`);
  return h;
}
/** A page in a fresh workspace with these members. */
async function workspace(...members: string[]): Promise<{ ws: string; page: string }> {
  const ws = newId("w_rev");
  const page = newId("p_rev");
  await pageRow(pool, page, ws);
  for (const user of members) await memberRow(pool, user, "member", ws);
  return { ws, page };
}

/** Access decided by a table the test changes, counting each check. */
function levels(initial: Access = "edit", delayMs = 0) {
  const table = new Map<string, Access>();
  const checks: string[] = [];
  return {
    checks,
    set: (user: string, page: string, level: Access) => table.set(`${user} ${page}`, level),
    access: async ({ userId }: { userId: string }, page: string): Promise<Access> => {
      checks.push(`${userId} ${page}`);
      const level = table.get(`${userId} ${page}`) ?? initial;
      if (delayMs > 0) await sleep(delayMs);
      return level;
    },
  };
}

/** The pid of the server's listening connection in this test database. */
async function listenerPid(): Promise<number | null> {
  const { rows } = await pool.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query = $1", [`LISTEN ${ACCESS_CHANNEL}`]);
  return rows.length === 1 ? rows[0]!.pid : null;
}

describe("positive", () => {
  it("closes a removed member's connection with 4403 and purges it, and leaves another member's open", async () => {
    const alice = newId("u_alice");
    const bob = newId("u_bob");
    const { ws, page } = await workspace(alice, bob);
    const server = await serve();
    const a = await opened(server, page, alice);
    const b = await opened(server, page, bob);
    await memberRow(pool, alice, "member", ws, true);
    await notifyAccess(pool, { users: [alice] });
    await until(() => a.status === "revoked", "alice's page closes");
    expect(closeCode(a.reason ?? "")).toBe(REVOKED);
    expect(a.purged).toBe(true);
    addParagraph(b.doc, "b_still");
    await until(() => b.saved, "bob still saves");
    expect(b.status).toBe("open");
  });

  it("closes every connection to a trashed page, and none to another page", async () => {
    const alice = newId("u_alice");
    const bob = newId("u_bob");
    const { ws, page } = await workspace(alice, bob);
    const other = newId("p_rev");
    await pageRow(pool, other, ws);
    const server = await serve();
    const a = await opened(server, page, alice);
    const b = await opened(server, page, bob);
    const c = await opened(server, other, alice);
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [page]);
    await notifyAccess(pool, { pages: [page] });
    await until(() => a.status === "revoked" && b.status === "revoked", "both connections to the trashed page close");
    addParagraph(c.doc, "c_still");
    await until(() => c.saved, "the other page still saves");
  });

  it("closes with 4430 when edit becomes view, reports unsent edits, and reopens view only", async () => {
    const t = levels("edit", 200);
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({ access: t.access });
    const a = await opened(server, page, "alice");
    expect(a.readOnly).toBe(false);
    t.set("alice", page, "view");
    const before = t.checks.length;
    await notifyAccess(pool, { users: ["alice"] });
    await until(() => t.checks.length > before, "the check starts");
    // An edit sent while the check is still running waits for it, and is refused.
    addParagraph(a.doc, "b_late");
    await until(() => a.status === "access-changed", "the downgrade closes the page");
    expect(closeCode(a.reason ?? "")).toBe(LEVEL_CHANGED);
    expect(a.unsent).toBe(true);
    expect(a.purged).toBe(false);
    const again = await opened(server, page, "alice");
    expect(again.readOnly).toBe(true);
    expect(await storedText(pool, page)).not.toContain("b_late");
  });

  it("closes with 4430 when view becomes edit, and reopens editable", async () => {
    const t = levels("view");
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({ access: t.access });
    const a = await opened(server, page, "alice");
    expect(a.readOnly).toBe(true);
    t.set("alice", page, "edit");
    await notifyAccess(pool, { pages: [page] });
    await until(() => a.status === "access-changed", "the upgrade closes the page");
    expect(a.unsent).toBe(false);
    const again = await opened(server, page, "alice");
    expect(again.readOnly).toBe(false);
    addParagraph(again.doc, "b_now");
    await until(() => again.saved, "the reopened page saves");
  });

  it("opens the comment level view only, closes it with 4430 for edit, and refuses its edits meanwhile (M5 PR 1)", async () => {
    const t = levels("comment");
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({ access: t.access });
    const refused = await opened(server, page, "bob");
    expect(refused.readOnly).toBe(true);
    addParagraph(refused.doc, "b_refused");
    const a = await opened(server, page, "alice");
    expect(a.readOnly).toBe(true);
    t.set("alice", page, "edit");
    await notifyAccess(pool, { pages: [page] });
    await until(() => a.status === "access-changed", "the upgrade closes the page");
    const again = await opened(server, page, "alice");
    expect(again.readOnly).toBe(false);
    expect(await storedText(pool, page)).not.toContain("b_refused");
  });
});

describe("negative", () => {
  it("keeps a connection open from view to comment: both are view only to the page's text", async () => {
    const t = levels("view");
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({ access: t.access });
    const a = await opened(server, page, "alice");
    t.set("alice", page, "comment");
    const before = t.checks.length;
    await notifyAccess(pool, { pages: [page] });
    await until(() => t.checks.length > before, "the access check runs again");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(a.status).toBe("open");
    expect(a.readOnly).toBe(true);
  });

  it("leaves a connection open when the check finds its access unchanged", async () => {
    const t = levels();
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({ access: t.access });
    const a = await opened(server, page, "alice");
    const before = t.checks.length;
    await notifyAccess(pool, { users: ["alice"] });
    await until(() => t.checks.length > before, "the access check runs again");
    addParagraph(a.doc, "b_ok");
    await until(() => a.saved, "alice still saves");
    expect(a.status).toBe("open");
  });

  it("doesn't check connections a notice doesn't name, and ignores what it can't read", async () => {
    const t = levels();
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({ access: t.access });
    const a = await opened(server, page, "alice");
    const before = t.checks.length;
    await notifyAccess(pool, { users: ["someone_else"] });
    await notifyAccess(pool, { pages: ["another_page"] });
    await pool.query("SELECT pg_notify($1, $2), pg_notify($1, $3)", [ACCESS_CHANNEL, "not json", '{"x":["alice"]}']);
    // Then one that does name alice: once it is handled, the ones before it have been too.
    t.set("alice", page, "none");
    await notifyAccess(pool, { users: ["alice"] });
    await until(() => a.status === "revoked", "the last notice is handled");
    expect(t.checks.slice(before)).toEqual([`alice ${page}`]);
  });

  it("keeps a connection whose check failed, and checks it again at its next message", async () => {
    let failing = true;
    let level: Access = "edit";
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({
      access: async () => {
        if (failing && level === "none") throw new Error("database down");
        return level;
      },
    });
    const a = await opened(server, page, "alice");
    level = "none";
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      await notifyAccess(pool, { users: ["alice"] });
      await until(() => errors.length > 0, "the failed check is reported");
    } finally {
      console.error = original;
    }
    expect(a.status).toBe("open");
    failing = false;
    addParagraph(a.doc, "b_next");
    await until(() => a.status === "revoked", "the next message checks again and closes");
    expect(a.purged).toBe(true);
  });
});

describe("edge cases", () => {
  it("a revocation notice that lands while the page is loading stops its content from being sent", async () => {
    const alice = newId("u_alice");
    const { ws, page } = await workspace(alice);
    let loading = () => {};
    const started = new Promise<void>((r) => (loading = r));
    const server = await serve({
      extensions: [
        {
          onLoadDocument: async () => {
            loading();
            await sleep(150);
          },
        },
      ],
    });
    const a = open(server, page, alice);
    await started;
    await memberRow(pool, alice, "member", ws, true);
    await notifyAccess(pool, { users: [alice] });
    await until(() => a.status === "revoked", "the revocation reaches the client");
    expect(a.purged).toBe(true);
  });

  it("a downgrade notice that lands while the page is loading reopens it view only", async () => {
    const t = levels();
    const page = newId("p_rev");
    await pageRow(pool, page);
    let loading = () => {};
    const started = new Promise<void>((r) => (loading = r));
    const server = await serve({
      access: t.access,
      extensions: [
        {
          onLoadDocument: async () => {
            loading();
            await sleep(150);
          },
        },
      ],
    });
    const a = open(server, page, "alice");
    await started;
    t.set("alice", page, "view");
    await notifyAccess(pool, { pages: [page] });
    await until(() => a.status === "access-changed", "the change reaches the client");
    expect((await opened(server, page, "alice")).readOnly).toBe(true);
  });

  it("re-checks every connection after the listener reconnects, catching a change it missed", async () => {
    const t = levels();
    const page = newId("p_rev");
    await pageRow(pool, page);
    const server = await serve({ access: t.access });
    const a = await opened(server, page, "alice");
    const pid = await listenerPid();
    expect(pid).not.toBeNull();
    t.set("alice", page, "none");
    // No notice: the change happens while the listener is gone, as if its notice were lost.
    await pool.query("SELECT pg_terminate_backend($1)", [pid]);
    await until(() => a.status === "revoked", "the re-check after reconnecting closes the page");
    await until(async () => (await listenerPid()) !== null, "a new listener");
    expect(await listenerPid()).not.toBe(pid);
    // And notices arrive again.
    const b = await opened(server, page, "bob");
    t.set("bob", page, "none");
    await notifyAccess(pool, { users: ["bob"] });
    await until(() => b.status === "revoked", "a notice after reconnecting");
  });

  it("re-checks only the open pages of the workspace a notice names", async () => {
    const t = levels();
    const mine = await workspace();
    const theirs = await workspace();
    const server = await serve({ access: t.access });
    await opened(server, mine.page, "alice");
    await opened(server, theirs.page, "alice");
    const before = t.checks.length;
    await notifyAccess(pool, { workspace: mine.ws });
    await notifyAccess(pool, { workspace: newId("w_empty") });
    await until(() => t.checks.length > before, "the workspace notice's check");
    await sleep(50);
    t.set("alice", mine.page, "none");
    await notifyAccess(pool, { pages: [mine.page] });
    await until(() => t.checks.length >= before + 2, "both checks of alice's page");
    await sleep(50);
    expect(t.checks.slice(before)).toEqual([`alice ${mine.page}`, `alice ${mine.page}`]);
  });

  it("closes once for a burst of notices, and a later open is refused", async () => {
    const alice = newId("u_alice");
    const { ws, page } = await workspace(alice);
    const server = await serve();
    const a = await opened(server, page, alice);
    let closes = 0;
    a.onChange(() => {
      if (a.status === "revoked") closes++;
    });
    await memberRow(pool, alice, "member", ws, true);
    for (let i = 0; i < 5; i++) await notifyAccess(pool, { users: [alice, alice] });
    await until(() => a.status === "revoked", "the close");
    await sleep(100);
    expect(closes).toBe(1);
    const again = open(server, page, alice);
    await until(() => again.status === "denied", "a new open is refused");
  });

  it("works without the listener when asked, and stops cleanly with it", async () => {
    const t = levels();
    const page = newId("p_rev");
    await pageRow(pool, page);
    const quiet = await serve({ access: t.access, listen: false });
    const a = await opened(quiet, page, "alice");
    t.set("alice", page, "none");
    await notifyAccess(pool, { users: ["alice"] });
    await sleep(150);
    expect(a.status).toBe("open");
    expect(await listenerPid()).toBeNull();
    const loud = await serve({ access: t.access });
    expect(await listenerPid()).not.toBeNull();
    await loud.stop();
    servers.splice(servers.indexOf(loud), 1);
    await until(async () => (await listenerPid()) === null, "the listener's connection is let go");
  });
});

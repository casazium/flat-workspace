import type { PowerSyncBackendConnector, SyncStatus } from "@powersync/common";
import { describe, expect, it } from "vitest";
import { ApiError } from "../workspace/api.ts";
import { SYNCED_TABLES } from "./schema.ts";
import { rowsConnector, rowsDatabaseName, rowsOf, rowsOwner, ROWS_PREFIX, type RowDb } from "./store.ts";

type Status = { connected?: boolean; hasSynced?: boolean; lastSyncedAt?: Date; dataFlowStatus: { downloading?: boolean } };

/** A PowerSync database a test drives: it records calls and lets the test fire changes and status updates. */
function fakeDb({ hasSynced = false, lastSyncedAt }: { hasSynced?: boolean; lastSyncedAt?: Date } = {}) {
  const calls: string[] = [];
  const status: Status = { hasSynced, ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }), dataFlowStatus: {} };
  let onChange: (() => void) | null = null;
  let changeOptions: unknown = null;
  let statusChanged: ((s: SyncStatus) => void) | null = null;
  let connectResult: Promise<void> = Promise.resolve();
  const db = {
    get currentStatus() {
      return status as unknown as SyncStatus;
    },
    connect: (connector: PowerSyncBackendConnector, options: unknown) => {
      calls.push(`connect ${JSON.stringify(options)}`);
      void connector;
      return connectResult;
    },
    disconnect: async () => void calls.push("disconnect"),
    disconnectAndClear: async () => void calls.push("disconnectAndClear"),
    close: async () => void calls.push("close"),
    onChangeWithCallback: (handler: { onChange: () => void }, options: unknown) => {
      onChange = handler.onChange;
      changeOptions = options;
      return () => {
        calls.push("stop changes");
        onChange = null;
      };
    },
    registerListener: (listener: { statusChanged: (s: SyncStatus) => void }) => {
      statusChanged = listener.statusChanged;
      return () => {
        calls.push("stop status");
        statusChanged = null;
      };
    },
    ready: true,
    async execute(this: { ready: boolean }, sql: string, params: unknown[] = []) {
      if (this?.ready !== true) throw new TypeError("execute called without its database");
      calls.push(`execute ${sql.split(/\s+/).slice(0, 3).join(" ")} ${JSON.stringify(params)}`);
    },
    async writeTransaction<T>(
      this: { ready: boolean },
      work: (tx: { execute: (sql: string, params?: unknown[]) => Promise<void>; getAll: (sql: string) => Promise<unknown[]> }) => Promise<T>,
    ) {
      if (this?.ready !== true) throw new TypeError("writeTransaction called without its database");
      calls.push("begin");
      // Every page a write names is one this database holds as a page row.
      const held = (sql: string) => (sql.includes("FROM page WHERE id = ?") ? [{ workspaceId: "w_1", parentId: null }] : []);
      const result = await work({ execute: async (sql) => void calls.push(`tx ${sql.split(/\s+/).slice(0, 2).join(" ")}`), getAll: async (sql) => held(sql) });
      calls.push("commit");
      return result;
    },
    // Uses `this`, as PowerSync's own does, so a read that loses the database fails here too.
    async getAll<T>(this: { ready: boolean }, sql: string) {
      if (this?.ready !== true) throw new TypeError("getAll called without its database");
      calls.push(`getAll ${sql.split(/\s+/).slice(0, 3).join(" ")}`);
      return [] as T[];
    },
  };
  return {
    db: db as unknown as RowDb,
    calls,
    status,
    changeOptions: () => changeOptions,
    fireChange: () => onChange?.(),
    fireStatus: (next: Status) => {
      Object.assign(status, next);
      statusChanged?.(status as unknown as SyncStatus);
    },
    failConnect: (error: Error) => {
      connectResult = Promise.reject(error);
    },
  };
}
const connector = {} as PowerSyncBackendConnector;
const noUpload = async () => {};
const at = (s: number) => new Date(Date.UTC(2026, 11, 8, 0, 0, s));

describe("positive", () => {
  it("connects at once, without upload throttling, and reads through the database", async () => {
    const f = fakeDb();
    const rows = rowsOf(f.db, connector);
    expect(f.calls[0]).toBe('connect {"crudUploadThrottleMs":0,"retryDelayMs":1000}');
    expect(await rows.pages("w_1")).toEqual([]);
    expect(f.calls.at(-1)).toBe("getAll WITH RECURSIVE gone(id)");
  });

  it("writes pages in one transaction each, and reads the queue and the couldn't-save list through the database", async () => {
    const f = fakeDb();
    const rows = rowsOf(f.db, connector);
    f.calls.length = 0;
    const id = await rows.writes.create("w_1", null);
    expect(id).toMatch(/^p_[A-Za-z0-9_-]{16}$/);
    await rows.writes.rename(id, "Plan");
    await rows.dismiss("o_1");
    expect(await rows.creating()).toEqual(new Set());
    expect(await rows.unsent()).toBe(0);
    expect(await rows.unsaved()).toEqual([]);
    expect(f.calls).toEqual([
      "begin",
      "tx INSERT INTO",
      "commit",
      "begin",
      "tx UPDATE page",
      "commit",
      'execute DELETE FROM unsaved ["o_1"]',
      "getAll SELECT CASE json_extract(data,",
      "getAll SELECT count(*) AS",
      "getAll SELECT id, row_table,",
    ]);
  });

  it("tells listeners when any synced table changes", () => {
    const f = fakeDb();
    const rows = rowsOf(f.db, connector);
    let heard = 0;
    rows.onChange(() => heard++);
    f.fireChange();
    f.fireChange();
    expect(heard).toBe(2);
    expect(f.changeOptions()).toEqual({ tables: [...SYNCED_TABLES, "unsaved", "ps_crud"], throttleMs: 30 });
  });

  it("tells listeners each time a full sync completes, and reports having synced", () => {
    const f = fakeDb();
    const rows = rowsOf(f.db, connector);
    let syncs = 0;
    rows.onSynced(() => syncs++);
    expect(rows.synced()).toBe(false);
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(1), dataFlowStatus: { downloading: false } });
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(2), dataFlowStatus: {} });
    expect(syncs).toBe(2);
    expect(rows.synced()).toBe(true);
  });

  it("closes by disconnecting and closing, and clears by deleting the rows as well", async () => {
    const a = fakeDb();
    await rowsOf(a.db, connector).close();
    expect(a.calls.slice(1)).toEqual(["stop changes", "stop status", "disconnect", "close"]);
    const b = fakeDb();
    await rowsOf(b.db, connector).clear();
    expect(b.calls.slice(1)).toEqual(["stop changes", "stop status", "disconnectAndClear", "close"]);
  });

  it("gives PowerSync its address on the app's origin and apps/server's token, with its expiry", async () => {
    const c = rowsConnector("https://app.example.test", async () => ({ token: "t.k.n", expiresAt: "2026-12-08T01:00:00Z" }), () => {}, noUpload);
    expect(await c.fetchCredentials()).toEqual({ endpoint: "https://app.example.test/powersync", token: "t.k.n", expiresAt: new Date("2026-12-08T01:00:00Z") });
    // Uploads are upload.ts's: the connector hands them over as they are.
    expect(c.uploadData).toBe(noUpload);
  });

  it("reads the owner back from a database's name", () => {
    expect(rowsOwner(rowsDatabaseName("u_1", "i_1"))).toBe("u_1");
    expect(rowsOwner(rowsDatabaseName("u:1/é", "i:2"))).toBe("u:1/é");
  });

  it("names each user's database apart, per install", () => {
    expect(rowsDatabaseName("u_1", "i_1")).toBe(`${ROWS_PREFIX}u_1:i_1.sqlite`);
    expect(rowsDatabaseName("u_1", "i_1")).not.toBe(rowsDatabaseName("u_2", "i_1"));
    expect(rowsDatabaseName("u_1", "i_1")).not.toBe(rowsDatabaseName("u_1", "i_2"));
  });
});

describe("negative", () => {
  it("says the account is signed out when apps/server refuses the token with 401, and gives PowerSync no credentials", async () => {
    let signedOut = 0;
    const c = rowsConnector("https://app.example.test", async () => Promise.reject(new ApiError(401, "sign in first")), () => signedOut++, noUpload);
    expect(await c.fetchCredentials()).toBeNull();
    expect(signedOut).toBe(1);
  });

  it("stays signed in when the token can't be had for another reason", async () => {
    let signedOut = 0;
    for (const error of [new ApiError(0, "can't reach the server"), new ApiError(409, "join a workspace first"), new ApiError(500, "x"), new TypeError("boom")]) {
      const c = rowsConnector("https://app.example.test", async () => Promise.reject(error), () => signedOut++, noUpload);
      expect(await c.fetchCredentials()).toBeNull();
    }
    expect(signedOut).toBe(0);
  });

  it("isn't stopped by a connection that fails: the device's rows still read", async () => {
    const f = fakeDb();
    f.failConnect(new Error("offline"));
    const rows = rowsOf(f.db, connector);
    await new Promise((r) => setTimeout(r, 0));
    expect(await rows.workspaces("u_1")).toEqual([]);
  });

  it("doesn't count a sync that is still downloading, hasn't completed, or didn't move on", () => {
    const f = fakeDb({ hasSynced: true, lastSyncedAt: at(5) });
    const rows = rowsOf(f.db, connector);
    let syncs = 0;
    rows.onSynced(() => syncs++);
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(5), dataFlowStatus: {} });
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(6), dataFlowStatus: { downloading: true } });
    f.fireStatus({ hasSynced: false, lastSyncedAt: at(7), dataFlowStatus: {} });
    f.status.lastSyncedAt = undefined as unknown as Date;
    f.fireStatus({ hasSynced: true, dataFlowStatus: {} });
    expect(syncs).toBe(0);
  });

  it("stops telling a listener once it unsubscribes, and everyone once put away", async () => {
    const f = fakeDb();
    const rows = rowsOf(f.db, connector);
    let a = 0;
    let b = 0;
    const off = rows.onChange(() => a++);
    rows.onSynced(() => b++);
    off();
    f.fireChange();
    await rows.close();
    f.fireChange();
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(9), dataFlowStatus: {} });
    expect([a, b]).toEqual([0, 0]);
  });
});

describe("edge cases", () => {
  it("counts the first sync after opening a device that had synced before, once it moves on", () => {
    const f = fakeDb({ hasSynced: true, lastSyncedAt: at(1) });
    const rows = rowsOf(f.db, connector);
    expect(rows.synced()).toBe(true);
    let syncs = 0;
    rows.onSynced(() => syncs++);
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(1), dataFlowStatus: {} });
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(3), dataFlowStatus: {} });
    f.fireStatus({ hasSynced: true, lastSyncedAt: at(3), dataFlowStatus: {} });
    expect(syncs).toBe(1);
  });

  it("tells a sync that ends now from an earlier visit's, whose time PowerSync reads only after opening", () => {
    const f = fakeDb();
    const rows = rowsOf(f.db, connector, at(3).getTime());
    const heard: boolean[] = [];
    rows.onSynced((now) => void heard.push(now));
    f.fireStatus({ connected: false, hasSynced: true, lastSyncedAt: at(1), dataFlowStatus: {} });
    // Another tab's, on the connection they share, from before this one opened.
    f.fireStatus({ connected: true, hasSynced: true, lastSyncedAt: at(2), dataFlowStatus: {} });
    expect(heard).toEqual([false, false]);
    // In the second it was opened, then later.
    f.fireStatus({ connected: true, hasSynced: true, lastSyncedAt: at(3), dataFlowStatus: {} });
    f.fireStatus({ connected: true, hasSynced: true, lastSyncedAt: at(4), dataFlowStatus: {} });
    expect(heard).toEqual([false, false, true, true]);
  });

  it("lets a listener unsubscribe while being told, without skipping the others", () => {
    const f = fakeDb();
    const rows = rowsOf(f.db, connector);
    const heard: string[] = [];
    const off = rows.onChange(() => {
      heard.push("first");
      off();
    });
    rows.onChange(() => heard.push("second"));
    f.fireChange();
    f.fireChange();
    expect(heard).toEqual(["first", "second", "second"]);
  });

  it("reads no owner from a name that isn't a rows database's, or is damaged", () => {
    for (const name of ["fw1:u:s:p", `${ROWS_PREFIX}u`, `${ROWS_PREFIX}u:i:x`, `${ROWS_PREFIX}%E0%A4%A:i`]) expect(rowsOwner(name), name).toBeNull();
    expect(rowsOwner(`${ROWS_PREFIX}:.sqlite`)).toBe("");
  });

  it("encodes ids that would break the name apart, Unicode included", () => {
    expect(rowsDatabaseName("u:1/é", "i:2")).toBe(`${ROWS_PREFIX}u%3A1%2F%C3%A9:i%3A2.sqlite`);
    expect(rowsDatabaseName("", "")).toBe(`${ROWS_PREFIX}:.sqlite`);
  });

  it("leaves out an expiry it can't read, and keeps an origin's port", async () => {
    const c = rowsConnector("http://localhost:4321", async () => ({ token: "t", expiresAt: "not a date" }), () => {}, noUpload);
    expect(await c.fetchCredentials()).toEqual({ endpoint: "http://localhost:4321/powersync", token: "t" });
  });
});

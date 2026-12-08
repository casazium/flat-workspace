// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type { PowerSyncBackendConnector } from "@powersync/common";
import { beforeEach, describe, expect, it } from "vitest";
import { ApiError } from "../workspace/api.ts";
import { browserRows, deleteIndexedDb, INSTALL_KEY, installId, sweepRows } from "./browser.ts";
import { ROWS_PREFIX, rowsDatabaseName, type RowDb } from "./store.ts";

function memory() {
  const map = new Map<string, string>();
  return { map, storage: { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) } };
}

/** The smallest database `rowsOf` accepts; records what it was told and keeps the connector it was given. */
function fakeMake() {
  const made: Array<{ name: string; calls: string[]; connector: () => PowerSyncBackendConnector | null }> = [];
  const make = (name: string): RowDb => {
    const calls: string[] = [];
    let given: PowerSyncBackendConnector | null = null;
    made.push({ name, calls, connector: () => given });
    return {
      currentStatus: { hasSynced: false, dataFlowStatus: {} },
      connect: async (connector: PowerSyncBackendConnector) => {
        given = connector;
      },
      disconnect: async () => void calls.push("disconnect"),
      disconnectAndClear: async () => void calls.push("disconnectAndClear"),
      close: async () => void calls.push("close"),
      onChangeWithCallback: () => () => {},
      registerListener: () => () => {},
      getAll: async () => [],
    } as unknown as RowDb;
  };
  return { made, make };
}

async function idbNames(): Promise<string[]> {
  return (await indexedDB.databases()).map((d) => d.name ?? "");
}
async function createIdb(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });
}

/** A page that records its listeners and can fire `pagehide` and `pageshow`. */
function fakePage() {
  const listeners = new Map<string, Set<(event: { persisted?: boolean }) => void>>();
  return {
    listeners,
    addEventListener: (type: string, f: (event: { persisted?: boolean }) => void) => void listeners.set(type, (listeners.get(type) ?? new Set()).add(f)),
    removeEventListener: (type: string, f: (event: { persisted?: boolean }) => void) => void listeners.get(type)?.delete(f),
    fire: (type: "pagehide" | "pageshow", persisted = false) => {
      for (const f of [...(listeners.get(type) ?? [])]) f({ persisted });
    },
    count: () => [...listeners.values()].reduce((n, set) => n + set.size, 0),
  };
}
const options = (extra: Partial<Parameters<typeof browserRows>[0]>) => ({
  origin: "https://app.example.test",
  token: async () => ({ token: "t", expiresAt: "x" }),
  storage: memory().storage,
  ...extra,
});

// Each test starts with no databases, so one test's leftovers can't pass or fail another.
beforeEach(async () => {
  for (const d of await indexedDB.databases()) if (d.name !== undefined) await deleteIndexedDb(indexedDB, d.name);
});

describe("positive", () => {
  it("makes an install id once and keeps it", () => {
    const { map, storage } = memory();
    let n = 0;
    const random = () => `id_${++n}`;
    expect(installId(storage, random)).toBe("id_1");
    expect(installId(storage, random)).toBe("id_1");
    expect(map.get(INSTALL_KEY)).toBe("id_1");
  });

  it("opens each user's database by user and install, with a connector to the app's PowerSync and apps/server's token", async () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    const { open } = browserRows({ origin: "https://app.example.test", token: async () => ({ token: "tok", expiresAt: "2026-12-08T01:00:00Z" }), storage, make });
    open("u_1", () => {});
    open("u_2", () => {});
    const install = storage.getItem(INSTALL_KEY)!;
    expect(made.map((m) => m.name)).toEqual([`${ROWS_PREFIX}u_1:${install}.sqlite`, `${ROWS_PREFIX}u_2:${install}.sqlite`]);
    await new Promise((r) => setTimeout(r, 0));
    expect((await made[0]!.connector()!.fetchCredentials())?.endpoint).toBe("https://app.example.test/powersync");
  });

  it("deletes the user's database file when clearing, and only closes it otherwise", async () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    const { open } = browserRows({ origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage, make, idb: indexedDB });
    const a = open("u_a", () => {});
    const b = open("u_b", () => {});
    for (const m of made) await createIdb(m.name);
    await b.close();
    expect(made[1]!.calls).toEqual(["disconnect", "close"]);
    await a.clear();
    expect(made[0]!.calls).toEqual(["disconnectAndClear", "close"]);
    const names = await idbNames();
    expect(names).not.toContain(made[0]!.name);
    expect(names).toContain(made[1]!.name);
  });
});

describe("positive, leaving the page", () => {
  it("closes the database as the page goes, once, and loads afresh if the page comes back from the back-forward cache", async () => {
    const page = fakePage();
    const { made, make } = fakeMake();
    let reloads = 0;
    const rows = browserRows(options({ make, page, reload: () => reloads++ })).open("u_1", () => {});
    page.fire("pagehide", true);
    await new Promise((r) => setTimeout(r, 0));
    expect(made[0]!.calls).toEqual(["disconnect", "close"]);
    page.fire("pageshow", true);
    expect(reloads).toBe(1);
    // The workspace closing it afterwards doesn't close it again, and leaves no listener behind.
    await rows.close();
    page.fire("pagehide");
    expect(made[0]!.calls).toEqual(["disconnect", "close"]);
    expect(page.count()).toBe(0);
  });
});

describe("positive, sweeping", () => {
  it("deletes every user's rows database but the one kept, and leaves page copies and other databases alone", async () => {
    const names = [rowsDatabaseName("u_keep", "i"), rowsDatabaseName("u_old", "i"), rowsDatabaseName("u_old", "other-install"), "fw1:u_old:s:p", "unrelated"];
    for (const n of names) await createIdb(n);
    const { sweep } = browserRows({ origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage: memory().storage, idb: indexedDB });
    expect((await sweep("u_keep")).sort()).toEqual([rowsDatabaseName("u_old", "i"), rowsDatabaseName("u_old", "other-install")].sort());
    expect(await idbNames()).toEqual(expect.arrayContaining([rowsDatabaseName("u_keep", "i"), "fw1:u_old:s:p", "unrelated"]));
    expect(await sweep(null)).toEqual([rowsDatabaseName("u_keep", "i")]);
    expect((await idbNames()).filter((n) => n.startsWith(ROWS_PREFIX))).toEqual([]);
    for (const n of ["fw1:u_old:s:p", "unrelated"]) await deleteIndexedDb(indexedDB, n);
  });
});

describe("negative", () => {
  it("sweeps nothing without IndexedDB, or without a way to list its databases", async () => {
    expect(await sweepRows(undefined, null)).toEqual([]);
    expect(await sweepRows({ deleteDatabase: () => { throw new Error("not called"); } } as unknown as IDBFactory, null)).toEqual([]);
  });

  it("passes a refused token on as signed out, for the user whose rows asked", async () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    const out: string[] = [];
    const { open } = browserRows({ origin: "https://app.example.test", token: async () => Promise.reject(new ApiError(401, "sign in first")), storage, make });
    open("u_1", () => out.push("u_1"));
    await new Promise((r) => setTimeout(r, 0));
    expect(await made[0]!.connector()!.fetchCredentials()).toBeNull();
    expect(out).toEqual(["u_1"]);
  });

  it("still names databases when storage is missing or throws, and after a damaged id", () => {
    expect(installId(undefined, () => "r")).toBe("r");
    const boom = () => {
      throw new Error("blocked");
    };
    expect(installId({ getItem: boom, setItem: boom })).toBe("no-storage");
    const { map, storage } = memory();
    map.set(INSTALL_KEY, "");
    expect(installId(storage, () => "fresh")).toBe("fresh");
  });

  it("finishes deleting without IndexedDB, and when the database doesn't exist", async () => {
    await expect(deleteIndexedDb(undefined, "x")).resolves.toBeUndefined();
    await expect(deleteIndexedDb(indexedDB, "never-made")).resolves.toBeUndefined();
  });
});

describe("negative, leaving the page", () => {
  it("doesn't reload a page shown without having gone, or shown fresh rather than from the cache", async () => {
    const page = fakePage();
    const { made, make } = fakeMake();
    let reloads = 0;
    browserRows(options({ make, page, reload: () => reloads++ })).open("u_1", () => {});
    page.fire("pageshow", true);
    expect(reloads).toBe(0);
    expect(made[0]!.calls).toEqual([]);
    page.fire("pagehide");
    page.fire("pageshow", false);
    expect(reloads).toBe(0);
  });

  it("stops listening once the rows are closed or cleared, so a later page change touches nothing", async () => {
    const page = fakePage();
    const { made, make } = fakeMake();
    let reloads = 0;
    const service = browserRows(options({ make, page, reload: () => reloads++, idb: indexedDB }));
    await service.open("u_1", () => {}).close();
    await service.open("u_2", () => {}).clear();
    expect(page.count()).toBe(0);
    page.fire("pagehide", true);
    page.fire("pageshow", true);
    expect(reloads).toBe(0);
    expect(made.map((m) => m.calls)).toEqual([["disconnect", "close"], ["disconnectAndClear", "close"]]);
  });

  it("swallows a close that fails as the page goes", async () => {
    const page = fakePage();
    const { make } = fakeMake();
    const failing = (name: string) => ({ ...make(name), close: async () => Promise.reject(new Error("worker gone")) }) as RowDb;
    browserRows(options({ make: failing, page })).open("u_1", () => {});
    page.fire("pagehide");
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe("edge cases", () => {
  it("sweeps a damaged rows name, since it belongs to nobody it could keep", async () => {
    await createIdb(`${ROWS_PREFIX}%E0%A4%A:i.sqlite`);
    await createIdb(`${ROWS_PREFIX}no-install-part`);
    expect((await sweepRows(indexedDB, "u_1")).sort()).toEqual([`${ROWS_PREFIX}%E0%A4%A:i.sqlite`, `${ROWS_PREFIX}no-install-part`].sort());
    // With nobody kept, a damaged name goes too, though it names no owner.
    await createIdb(`${ROWS_PREFIX}%E0%A4%A:i.sqlite`);
    expect(await sweepRows(indexedDB, null)).toEqual([`${ROWS_PREFIX}%E0%A4%A:i.sqlite`]);
  });

  it("opens the same user twice on one install under the same name", () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    const { open } = browserRows({ origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage, make });
    open("u_1", () => {});
    open("u_1", () => {});
    expect(made[0]!.name).toBe(made[1]!.name);
  });

  it("opens without a page to listen to, as outside a window", async () => {
    const { made, make } = fakeMake();
    const rows = browserRows(options({ make, page: undefined })).open("u_1", () => {});
    await rows.close();
    expect(made[0]!.calls).toEqual(["disconnect", "close"]);
  });

  it("holds one close for each opening: two users' rows on one page close apart", async () => {
    const page = fakePage();
    const { made, make } = fakeMake();
    const service = browserRows(options({ make, page }));
    service.open("u_1", () => {});
    service.open("u_2", () => {});
    page.fire("pagehide");
    page.fire("pagehide");
    await new Promise((r) => setTimeout(r, 0));
    expect(made.map((m) => m.calls)).toEqual([["disconnect", "close"], ["disconnect", "close"]]);
  });

  it("uses a random id by default", () => {
    const a = installId(memory().storage);
    const b = installId(memory().storage);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });
});

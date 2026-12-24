// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import type { PowerSyncBackendConnector } from "@powersync/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE_WAIT_MS, deleteIndexedDb } from "../offline/delete-database.ts";
import { ApiError } from "../workspace/api.ts";
import { appleTouch, browserRows, INSTALL_KEY, installId, powerSyncOptions, sessionCheck, sweepRows } from "./browser.ts";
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
      execute: async (sql: string, params: unknown[] = []) => void calls.push(`execute ${sql.split(" ").slice(0, 3).join(" ")} ${JSON.stringify(params.slice(0, 3))}`),
      writeTransaction: async () => {},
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

// The real database can't open here (SQLite's WebAssembly needs a browser), so its constructor only records what it got.
const made = vi.hoisted(() => [] as unknown[]);
vi.mock("@powersync/web", async (actual) => ({
  ...(await actual<typeof import("@powersync/web")>()),
  PowerSyncDatabase: vi.fn(function (this: unknown, options: unknown) {
    made.push(options);
    throw new Error("not in a browser");
  }),
}));
afterEach(() => {
  made.length = 0;
  vi.unstubAllGlobals();
});
/** What `browserRows`, left to make its own database, passed to PowerSync on a browser like `hints`. */
function optionsMadeOn(hints: { userAgent: string; maxTouchPoints: number }) {
  vi.stubGlobal("navigator", { ...hints });
  const { open } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage: memory().storage });
  expect(() => open("u_1", () => {})).toThrow("not in a browser");
  return made.at(-1) as { database: Record<string, unknown> };
}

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
    const { open } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "tok", expiresAt: "2026-12-08T01:00:00Z" }), storage, make });
    open("u_1", () => {});
    open("u_2", () => {});
    const install = storage.getItem(INSTALL_KEY)!;
    expect(made.map((m) => m.name)).toEqual([`${ROWS_PREFIX}u_1:${install}.sqlite`, `${ROWS_PREFIX}u_2:${install}.sqlite`]);
    await new Promise((r) => setTimeout(r, 0));
    expect((await made[0]!.connector()!.fetchCredentials())?.endpoint).toBe("https://app.example.test/powersync");
  });

  it("notes the person whose rows are open as the maker of the pages and databases made in them (decision 0134)", async () => {
    const makers: unknown[] = [];
    const { make } = fakeMake();
    const execute = async (sql: string, params: unknown[] = []) => {
      const columns = /^INSERT INTO page \(([^)]*)\)/.exec(sql)?.[1]!.split(", ");
      // The kind and the title are written in the SQL, so the maker is the last value but one.
      if (columns !== undefined) makers.push(columns.at(-2) === "created_by" ? params.at(-2) : "no maker");
    };
    const { open } = browserRows({
      signedIn: async () => true,
      origin: "https://app.example.test",
      token: async () => ({ token: "t", expiresAt: "x" }),
      storage: memory().storage,
      make: (name) => ({ ...make(name), writeTransaction: (work: (tx: unknown) => Promise<unknown>) => work({ execute, getAll: async () => [] }) }) as unknown as RowDb,
    });
    for (const user of ["u_1", "u_2"]) {
      const rows = open(user, () => {});
      await rows.writes.create("w_1", null);
      await rows.databaseWrites.create("w_1", null);
    }
    expect(makers).toEqual(["u_1", "u_1", "u_2", "u_2"]);
  });

  it("uploads to apps/server on the app's origin with the install id, and lists a refusal in that user's own database", async () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    const sent: Array<{ url: string; body: { installId: string } }> = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string) as { installId: string } });
      return new Response(JSON.stringify({ results: [{ opId: "o_1", status: "rejected:forbidden", reason: "no" }] }), { status: 200 });
    }) as unknown as typeof fetch;
    const { open } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage, make, fetcher });
    open("u_1", () => {});
    await new Promise((r) => setTimeout(r, 0));
    let completed = 0;
    const tx = { crud: [{ op: "PATCH", table: "page", id: "p_1", opData: { title: "x" }, metadata: '{"opId":"o_1","createdAt":1}' }], transactionId: 1, complete: async () => void completed++ };
    await made[0]!.connector()!.uploadData({ getNextCrudTransaction: async () => tx } as never);
    expect(sent).toEqual([{ url: "https://app.example.test/api/sync/upload", body: expect.objectContaining({ installId: storage.getItem(INSTALL_KEY) }) }]);
    expect(made[0]!.calls).toEqual(['execute INSERT OR REPLACE ["o_1","page","p_1"]']);
    expect(completed).toBe(1);
  });

  it("asks apps/server whether a session is still good after an upload's 401, and signs out only when it says no", async () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    let good = false;
    const outs: string[] = [];
    const { open } = browserRows({
      signedIn: async () => good,
      origin: "",
      token: async () => ({ token: "t", expiresAt: "x" }),
      storage,
      make,
      fetcher: (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch,
    });
    open("u_1", () => outs.push("u_1"));
    await new Promise((r) => setTimeout(r, 0));
    const tx = { crud: [{ op: "PUT", table: "page", id: "p_1", opData: {}, metadata: '{"opId":"o_1","createdAt":1}' }], complete: async () => {} };
    const db = { getNextCrudTransaction: async () => tx } as never;
    await expect(made[0]!.connector()!.uploadData(db)).rejects.toThrow("signed out");
    good = true;
    await expect(made[0]!.connector()!.uploadData(db)).rejects.toThrow("signed out");
    expect(outs).toEqual(["u_1"]);
  });

  it("deletes the user's database file when clearing, and only closes it otherwise", async () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    const { open } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage, make, idb: indexedDB });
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

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1";
// What an iPad sends by default, and an iPhone asked for the desktop site: a Mac's Safari, word for word.
const MAC_SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

describe("positive, PowerSync's options", () => {
  it("turns PowerSync's shared worker off on an iPhone that says so", () => {
    expect(appleTouch({ userAgent: IPHONE, maxTouchPoints: 5 })).toBe(true);
    expect(powerSyncOptions("rows.sqlite", { userAgent: IPHONE, maxTouchPoints: 5 }).database).toMatchObject({ dbFilename: "rows.sqlite", enableMultiTabs: false });
  });

  it("turns it off on an iPad or a desktop-site iPhone, which say Macintosh but have a touch screen", () => {
    expect(appleTouch({ userAgent: MAC_SAFARI, maxTouchPoints: 5 })).toBe(true);
    expect(powerSyncOptions("rows.sqlite", { userAgent: MAC_SAFARI, maxTouchPoints: 5 }).database.enableMultiTabs).toBe(false);
  });

  it("gives those options to the database it makes itself", () => {
    expect(optionsMadeOn({ userAgent: MAC_SAFARI, maxTouchPoints: 5 }).database).toMatchObject({ enableMultiTabs: false });
  });
});

describe("positive, sweeping", () => {
  it("deletes every user's rows database but the one kept, and leaves page copies and other databases alone", async () => {
    const names = [rowsDatabaseName("u_keep", "i"), rowsDatabaseName("u_old", "i"), rowsDatabaseName("u_old", "other-install"), "fw1:u_old:s:p", "unrelated"];
    for (const n of names) await createIdb(n);
    const { sweep } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage: memory().storage, idb: indexedDB });
    expect((await sweep("u_keep")).sort()).toEqual([rowsDatabaseName("u_old", "i"), rowsDatabaseName("u_old", "other-install")].sort());
    expect(await idbNames()).toEqual(expect.arrayContaining([rowsDatabaseName("u_keep", "i"), "fw1:u_old:s:p", "unrelated"]));
    expect(await sweep(null)).toEqual([rowsDatabaseName("u_keep", "i")]);
    expect((await idbNames()).filter((n) => n.startsWith(ROWS_PREFIX))).toEqual([]);
    for (const n of ["fw1:u_old:s:p", "unrelated"]) await deleteIndexedDb(indexedDB, n);
  });
});

describe("positive, someone else signed in", () => {
  it("keeps the rows of those spared as well as the person signing in", async () => {
    for (const u of ["u_1", "u_10", "u_2", "ü 3"]) await createIdb(rowsDatabaseName(u, "i"));
    expect(await sweepRows(indexedDB, "u_1", new Set(["ü 3"]))).toEqual([rowsDatabaseName("u_10", "i"), rowsDatabaseName("u_2", "i")]);
    expect((await idbNames()).sort()).toEqual([rowsDatabaseName("u_1", "i"), rowsDatabaseName("ü 3", "i")].sort());
    // With nobody signed in, the spared stay all the same, asked of the service as the app does.
    const { sweep } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage: memory().storage, make: fakeMake().make });
    expect(await sweep(null, new Set(["ü 3"]))).toEqual([rowsDatabaseName("u_1", "i")]);
  });

  it("deletes one person's rows by name, whichever install made them, and nobody else's", async () => {
    for (const n of [rowsDatabaseName("u_1", "i"), rowsDatabaseName("u_1", "j"), rowsDatabaseName("u_10", "i"), `${ROWS_PREFIX}%E0%A4%A:i.sqlite`]) await createIdb(n);
    const service = (idb?: IDBFactory) => browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage: memory().storage, make: fakeMake().make, ...(idb === undefined ? {} : { idb }) });
    await service().remove("u_1");
    const left = await idbNames();
    expect(left).toContain(rowsDatabaseName("u_10", "i"));
    expect(left.filter((n) => n.includes("u_1:"))).toEqual([]);
    // A browser that can't list its databases has nothing it can delete by name.
    await expect(service({} as IDBFactory).remove("u_10")).resolves.toBeUndefined();
  });
});

describe("negative, someone else signed in", () => {
  it("takes no token for another person's rows, and says someone else is signed in", async () => {
    const jwt = (claims: unknown) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, "")}.s`;
    const { made, make } = fakeMake();
    const out: unknown[] = [];
    let token = jwt({ sub: "u_2" });
    const { open } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token, expiresAt: "2027-01-01T00:00:00Z" }), storage: memory().storage, make });
    open("u_1", (someoneElse) => out.push(someoneElse));
    await new Promise((r) => setTimeout(r, 0));
    expect(await made[0]!.connector()!.fetchCredentials()).toBeNull();
    expect(out).toEqual([true]);
    token = jwt({ sub: "u_1" });
    expect(await made[0]!.connector()!.fetchCredentials()).toMatchObject({ token });
    // One that doesn't say whose it is is PowerSync's to judge.
    for (token of [jwt({}), jwt(null), jwt({ sub: 5 }), "opaque", "a.%.c"]) expect(await made[0]!.connector()!.fetchCredentials(), token).toMatchObject({ token });
    expect(out).toEqual([true]);
  });
});

describe("negative", () => {
  it("takes a session as gone only when apps/server answers 401", async () => {
    expect(await sessionCheck(async () => ({}))()).toBe(true);
    expect(await sessionCheck(async () => ({ user: { id: "u_2" } }))()).toBe("u_2");
    expect(await sessionCheck(async () => Promise.reject(new ApiError(401, "sign in first")))()).toBe(false);
    for (const error of [new ApiError(0, "can't reach the server"), new ApiError(500, "internal"), new Error("odd")]) {
      expect(await sessionCheck(async () => Promise.reject(error))(), error.message).toBe(true);
    }
  });

  it("sweeps nothing without IndexedDB, or without a way to list its databases", async () => {
    expect(await sweepRows(undefined, null)).toEqual([]);
    expect(await sweepRows({ deleteDatabase: () => { throw new Error("not called"); } } as unknown as IDBFactory, null)).toEqual([]);
  });

  it("passes a refused token on as signed out, for the user whose rows asked", async () => {
    const { storage } = memory();
    const { made, make } = fakeMake();
    const out: string[] = [];
    const { open } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => Promise.reject(new ApiError(401, "sign in first")), storage, make });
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

  it("finishes clearing when the browser never says what became of the file", async () => {
    vi.useFakeTimers();
    try {
      const asked: string[] = [];
      const silent = { deleteDatabase: (n: string) => (asked.push(n), {}) } as unknown as IDBFactory;
      const { make, made } = fakeMake();
      const rows = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage: memory().storage, idb: silent, make }).open("u_1", () => {});
      let done = false;
      const cleared = rows.clear().then(() => (done = true));
      await vi.advanceTimersByTimeAsync(DELETE_WAIT_MS - 1);
      expect([asked, done]).toEqual([[made[0]!.name], false]);
      await vi.advanceTimersByTimeAsync(1);
      await cleared;
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("negative, PowerSync's options", () => {
  it("leaves PowerSync's own choice on a Mac, in Chrome, and on Android", () => {
    for (const hints of [
      { userAgent: MAC_SAFARI, maxTouchPoints: 0 },
      { userAgent: MAC_CHROME, maxTouchPoints: 0 },
      { userAgent: ANDROID, maxTouchPoints: 5 },
    ]) {
      expect(appleTouch(hints)).toBe(false);
      expect("enableMultiTabs" in powerSyncOptions("rows.sqlite", hints).database).toBe(false);
    }
  });

  it("leaves the choice to PowerSync in the database it makes itself on a Mac", () => {
    expect("enableMultiTabs" in optionsMadeOn({ userAgent: MAC_SAFARI, maxTouchPoints: 0 }).database).toBe(false);
  });
});

describe("edge cases", () => {
  it("takes a Mac with one touch point as a Mac, and finds an iPad or iPod by name in any case", () => {
    // Some Macs report one point for a trackpad or a pen tablet; Apple's touch devices report five.
    expect(appleTouch({ userAgent: MAC_SAFARI, maxTouchPoints: 1 })).toBe(false);
    expect(appleTouch({ userAgent: "mozilla/5.0 (ipad; cpu os 18_2 like mac os x)" })).toBe(true);
    expect(appleTouch({ userAgent: "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_8 like Mac OS X)" })).toBe(true);
  });

  it("treats a browser that says nothing about itself as not an Apple touch device", () => {
    expect(appleTouch({})).toBe(false);
    expect(appleTouch({ userAgent: "", maxTouchPoints: 10 })).toBe(false);
    expect(powerSyncOptions("rows.sqlite", {}).database).toEqual(expect.not.objectContaining({ enableMultiTabs: expect.anything() }));
  });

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
    const { open } = browserRows({ signedIn: async () => true, origin: "https://app.example.test", token: async () => ({ token: "t", expiresAt: "x" }), storage, make });
    open("u_1", () => {});
    open("u_1", () => {});
    expect(made[0]!.name).toBe(made[1]!.name);
  });

  it("uses a random id by default", () => {
    const a = installId(memory().storage);
    const b = installId(memory().storage);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });
});

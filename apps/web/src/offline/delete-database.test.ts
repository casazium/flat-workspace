import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE_WAIT_MS, deleteIndexedDb } from "./delete-database.ts";
import { purgeLocal } from "./local.ts";

/** Deleting what the device keeps, which signing out waits for (decision 0136). */
const open = (name: string) =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
const names = async () => (await indexedDB.databases()).map((d) => d.name);
type Request = { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void };
/** A browser that answers a deletion only when told to. */
function quiet(existing: string[] = []) {
  const requests: Array<{ name: string; request: Request }> = [];
  const idb = {
    databases: async () => existing.map((name) => ({ name, version: 1 })),
    deleteDatabase: (name: string) => {
      const request: Request = {};
      requests.push({ name, request });
      return request;
    },
  } as unknown as IDBFactory;
  return { idb, requests };
}
/** Whether it has finished, without waiting for it. */
function watch(work: Promise<unknown>) {
  const seen = { done: false };
  void work.then(() => (seen.done = true));
  return seen;
}

afterEach(() => void vi.useRealTimers());

describe("positive", () => {
  it("deletes the database named and no other", async () => {
    for (const name of ["a", "b"]) (await open(name)).close();
    await deleteIndexedDb(indexedDB, "a");
    expect(await names()).toEqual(["b"]);
    await deleteIndexedDb(indexedDB, "b");
    expect(await names()).toEqual([]);
  });
});

describe("negative", () => {
  beforeEach(() => void vi.useFakeTimers());

  it.each(["onsuccess", "onerror", "onblocked"] as const)("finishes at once at %s, leaving no timer", async (answer) => {
    const { idb, requests } = quiet();
    const seen = watch(deleteIndexedDb(idb, "a"));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.done).toBe(false);
    requests[0]!.request[answer]!();
    await vi.advanceTimersByTimeAsync(0);
    expect([seen.done, vi.getTimerCount()]).toEqual([true, 0]);
  });

  it("waits only so long for a browser that never answers", async () => {
    const { idb, requests } = quiet();
    const seen = watch(deleteIndexedDb(idb, "a"));
    await vi.advanceTimersByTimeAsync(DELETE_WAIT_MS - 1);
    expect([requests.length, seen.done]).toEqual([1, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.done).toBe(true);
  });

  it("fails when the browser refuses to be asked, leaving no timer", async () => {
    const refuses = { deleteDatabase: () => { throw new Error("not allowed"); } } as unknown as IDBFactory;
    await expect(deleteIndexedDb(refuses, "a")).rejects.toThrow("not allowed");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("edge cases", () => {
  it("has nothing to do without IndexedDB, or for a database that isn't there", async () => {
    await expect(deleteIndexedDb(undefined, "a")).resolves.toBeUndefined();
    await expect(deleteIndexedDb(indexedDB, "never made")).resolves.toBeUndefined();
  });

  it("takes an answer that comes after it stopped waiting", async () => {
    vi.useFakeTimers();
    const { idb, requests } = quiet();
    const work = deleteIndexedDb(idb, "a", 5);
    await vi.advanceTimersByTimeAsync(5);
    await work;
    expect(() => requests[0]!.request.onsuccess!()).not.toThrow();
  });

  it("waits for a person's page copies together, not one after another, and names them all", async () => {
    vi.useFakeTimers();
    const copies = ["fw1:u_1:s:p_a", "fw1:u_1:s:p_b", "fw1:u_1:s:p_c"];
    const { idb, requests } = quiet([...copies, "other"]);
    const work = purgeLocal(() => true, idb);
    const seen = watch(work);
    await vi.advanceTimersByTimeAsync(DELETE_WAIT_MS);
    expect([seen.done, requests.map((r) => r.name)]).toEqual([true, copies]);
    expect(await work).toEqual(copies);
  });
});

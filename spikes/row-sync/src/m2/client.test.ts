import { afterEach, describe, expect, it } from "vitest";
import { PageClient } from "./client.ts";

// The device helper on its own: nothing listens on port 1, so it never syncs, and its writes stay local.
const OFFLINE = { serviceUrl: "http://127.0.0.1:1", uploadUrl: "http://127.0.0.1:1/sync/upload" };
const open: PageClient[] = [];
const device = async (extra = {}) => {
  const c = await PageClient.open("dana", { ...OFFLINE, ...extra });
  open.push(c);
  return c;
};
afterEach(async () => {
  for (const c of open.splice(0)) await c.close();
});

describe("positive", () => {
  it("writes locally with a fresh opId and the clock's time on every operation", async () => {
    let t = 1_000;
    const c = await device({ now: () => t++ });
    await c.goOffline();
    await c.create({ id: "p1", workspace_id: "w", title: "One", sort_key: "a" });
    await c.update("p1", { title: "Two" });
    await c.remove("p1");
    const all = [];
    for (let next = await c.db.getNextCrudTransaction(); next; next = await c.db.getNextCrudTransaction()) {
      all.push(...next.crud);
      await next.complete();
    }
    const metas = all.map((e) => JSON.parse(e.metadata!) as { opId: string; createdAt: number });
    expect(all.map((e) => e.op)).toEqual(["PUT", "PATCH", "DELETE"]);
    expect(metas.map((m) => m.createdAt)).toEqual([1_000, 1_001, 1_002]);
    expect(new Set(metas.map((m) => m.opId)).size).toBe(3);
  });

  it("gives each device its own install id", async () => {
    const [a, b] = [await device(), await device({ maxBadAttempts: 1 })];
    expect(a.installId).not.toBe(b.installId);
    expect(a.installId).toMatch(/^install-[0-9a-f-]{36}$/);
  });
});

describe("negative", () => {
  it("refuses an update with nothing to change, and one to a page the device doesn't hold", async () => {
    const c = await device();
    await expect(c.update("p1", {})).rejects.toThrow("nothing to update");
    await expect(c.update("missing", { title: "x" })).rejects.toThrow("page missing isn't on this device");
    expect(await c.pendingWrites()).toBe(0);
  });

  it("gives up waiting for a first sync that never comes", async () => {
    const c = await device();
    await expect(c.waitForFirstSync(200)).rejects.toThrow(/no first sync within 200 ms|aborted|timed? ?out/i);
  });
});

describe("edge cases", () => {
  it("counts rows per table and keeps a pending write across going offline and online", async () => {
    const c = await device();
    await c.goOffline();
    await c.create({ id: "p1", workspace_id: "w", title: "Offline", sort_key: "a", scope: "private" });
    expect(await c.count("page")).toBe(1);
    expect(await c.count("guest_page")).toBe(0);
    expect(await c.pendingWrites()).toBe(1);
    await c.goOnline();
    expect(await c.pendingWrites()).toBe(1);
    expect((await c.pages())[0]).toMatchObject({ id: "p1", scope: "private", parent_id: null });
  });
});

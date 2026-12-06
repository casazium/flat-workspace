import type { AbstractPowerSyncDatabase } from "@powersync/common";
import { describe, expect, it, vi } from "vitest";
import { contractConnector, coversAll } from "./connector.ts";

type Entry = { op: string; table: string; id: string; opData?: Record<string, unknown>; metadata?: string };
const entry = (id: string, opId: string | null = `op-${id}`): Entry => ({
  op: "PATCH",
  table: "page",
  id,
  opData: { title: id },
  ...(opId === null ? {} : { metadata: JSON.stringify({ opId, createdAt: 1 }) }),
});

/** A fake queue holding one transaction; `complete` records whether it left the queue. */
function queue(crud: Entry[] | null) {
  const complete = vi.fn(async () => undefined);
  const db = { getNextCrudTransaction: async () => (crud === null ? null : { crud, complete }) } as unknown as AbstractPowerSyncDatabase;
  return { db, complete };
}

const respond = (status: number, body?: unknown) =>
  vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response(body === undefined ? null : JSON.stringify(body), { status }));
const results = (...pairs: [string, string, string?][]) => ({ results: pairs.map(([opId, status, original]) => ({ opId, status, ...(original ? { originalStatus: original } : {}) })) });
const make = (fetchImpl: ReturnType<typeof respond>, extra = {}) =>
  contractConnector({ serviceUrl: "http://ps", uploadUrl: "http://api/sync/upload", installId: "install-1", token: () => "t", fetchImpl, ...extra });

describe("positive", () => {
  it("gives PowerSync its endpoint and a fresh token", async () => {
    expect(await make(respond(200)).fetchCredentials()).toEqual({ endpoint: "http://ps", token: "t" });
  });

  it("sends the transaction with its metadata and install id, and completes it when every op is applied", async () => {
    const fetchImpl = respond(200, results(["op-a", "applied"], ["op-b", "duplicate", "applied"]));
    const { db, complete } = queue([entry("a"), entry("b")]);
    const c = make(fetchImpl);
    await c.uploadData(db);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://api/sync/upload");
    expect(init?.headers).toEqual({ "content-type": "application/json", authorization: "Bearer t" });
    const body = JSON.parse(String(init?.body));
    expect(body.installId).toBe("install-1");
    expect(body.ops[0]).toEqual({ op: "PATCH", table: "page", id: "a", data: { title: "a" }, metadata: entry("a").metadata });
    expect(complete).toHaveBeenCalledOnce();
    expect(c.couldntSave).toEqual([]);
  });

  it("completes a transaction with a rejected op and lists that op, with its reason", async () => {
    const { db, complete } = queue([entry("a"), entry("b"), entry("c")]);
    const c = make(respond(200, results(["op-a", "applied"], ["op-b", "rejected:cycle"], ["op-c", "duplicate", "rejected:not_found"])));
    await c.uploadData(db);
    expect(complete).toHaveBeenCalledOnce();
    expect(c.couldntSave).toEqual([
      { opId: "op-b", table: "page", id: "b", reason: "rejected:cycle" },
      { opId: "op-c", table: "page", id: "c", reason: "rejected:not_found" },
    ]);
  });
});

describe("negative", () => {
  it.each([500, 502, 503])("keeps the transaction queued on %i", async (status) => {
    const { db, complete } = queue([entry("a")]);
    await expect(make(respond(status)).uploadData(db)).rejects.toThrow(`upload failed with ${status}`);
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps the transaction queued on 401 and reports the signed-out state", async () => {
    const onSignedOut = vi.fn();
    const { db, complete } = queue([entry("a")]);
    const c = make(respond(401), { onSignedOut });
    await expect(c.uploadData(db)).rejects.toThrow("signed out");
    expect(onSignedOut).toHaveBeenCalledOnce();
    expect(c.signedOut).toBe(1);
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps a write without an opId queued and never sends it", async () => {
    const fetchImpl = respond(200);
    const { db, complete } = queue([entry("a"), entry("b", null)]);
    await expect(make(fetchImpl).uploadData(db)).rejects.toThrow("queued page b has no opId");
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });

  it("retries a 400 twice, then parks the whole transaction so the queue drains", async () => {
    const { db, complete } = queue([entry("a"), entry("b")]);
    const c = make(respond(400, { error: "bad" }));
    await expect(c.uploadData(db)).rejects.toThrow("not accepted (400)");
    await expect(c.uploadData(db)).rejects.toThrow("not accepted (400)");
    expect(complete).not.toHaveBeenCalled();
    await c.uploadData(db);
    expect(complete).toHaveBeenCalledOnce();
    expect(c.couldntSave.map((u) => [u.id, u.reason])).toEqual([
      ["a", "request refused (400)"],
      ["b", "request refused (400)"],
    ]);
  });

  it("treats a 200 that doesn't cover every op like a 400", async () => {
    const { db, complete } = queue([entry("a"), entry("b")]);
    const c = make(respond(200, results(["op-a", "applied"])), { maxBadAttempts: 1 });
    await c.uploadData(db);
    expect(complete).toHaveBeenCalledOnce();
    expect(c.couldntSave).toHaveLength(2);
  });

  it("lets a network error propagate, so PowerSync retries", async () => {
    const { db, complete } = queue([entry("a")]);
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(make(fetchImpl as never).uploadData(db)).rejects.toThrow("fetch failed");
    expect(complete).not.toHaveBeenCalled();
  });
});

describe("edge cases", () => {
  it("does nothing when the queue is empty", async () => {
    const fetchImpl = respond(200);
    await make(fetchImpl).uploadData(queue(null).db);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats a status it doesn't know, and a non-JSON 200, as not saved", async () => {
    const one = queue([entry("a")]);
    const c = make(respond(200, results(["op-a", "conflict"])));
    await c.uploadData(one.db);
    expect(c.couldntSave).toMatchObject([{ id: "a", reason: "conflict" }]);
    const two = queue([entry("b")]);
    const garbled = vi.fn(async () => new Response("<html>", { status: 200 }));
    const d = make(garbled as never, { maxBadAttempts: 1 });
    await d.uploadData(two.db);
    expect(d.couldntSave).toMatchObject([{ id: "b", reason: "request refused (200)" }]);
  });

  it("starts counting bad attempts again after a success", async () => {
    const reply = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(reply(400))
      .mockResolvedValueOnce(reply(200, results(["op-b", "applied"])))
      .mockResolvedValueOnce(reply(400));
    const c = make(fetchImpl, { maxBadAttempts: 2 });
    await expect(c.uploadData(queue([entry("a")]).db)).rejects.toThrow("not accepted");
    await c.uploadData(queue([entry("b")]).db);
    // Without the reset this would be the second bad attempt, and the transaction would be parked.
    const { db, complete } = queue([entry("c")]);
    await expect(c.uploadData(db)).rejects.toThrow("not accepted");
    expect(complete).not.toHaveBeenCalled();
  });

  it("checks coverage exactly: no missing, extra, repeated or malformed results", () => {
    expect(coversAll(["a", "b"], [{ opId: "b" }, { opId: "a" }])).toBe(true);
    expect(coversAll(["a", "b"], [{ opId: "a" }, { opId: "a" }])).toBe(false);
    expect(coversAll(["a"], [{ opId: "a" }, { opId: "b" }])).toBe(false);
    expect(coversAll(["a"], [{ opId: "z" }])).toBe(false);
    expect(coversAll(["a"], [null])).toBe(false);
    expect(coversAll(["a"], "results")).toBe(false);
    expect(coversAll([], [])).toBe(true);
  });

  it("reads an opId only from well-formed metadata", async () => {
    const { db } = queue([{ ...entry("a"), metadata: "not json" }]);
    await expect(make(respond(200)).uploadData(db)).rejects.toThrow("has no opId");
  });
});

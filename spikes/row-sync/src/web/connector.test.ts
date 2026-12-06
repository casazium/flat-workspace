import type { AbstractPowerSyncDatabase } from "@powersync/common";
import { describe, expect, it, vi } from "vitest";
import { pageConnector } from "./connector.ts";

const origin = "http://localhost:4331";

function queue(crud: { op: string; table: string; id: string; opData?: Record<string, unknown> }[] | null) {
  const complete = vi.fn(async () => undefined);
  const db = { getNextCrudTransaction: async () => (crud === null ? null : { crud, complete }) } as unknown as AbstractPowerSyncDatabase;
  return { db, complete };
}

const reply = (status: number) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(status === 204 ? null : "{}", { status }));

describe("positive", () => {
  it("points PowerSync at the page's own origin with the token", async () => {
    expect(await pageConnector({ origin, token: "t" }).fetchCredentials()).toEqual({ endpoint: `${origin}/powersync`, token: "t" });
  });

  it("uploads the transaction to /write/upload with the bearer token and completes it on 200", async () => {
    const fetchImpl = reply(200);
    const { db, complete } = queue([{ op: "PATCH", table: "db_row", id: "r1", opData: { title: "x" } }]);
    await pageConnector({ origin, token: "t", fetchImpl }).uploadData(db);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`${origin}/write/upload`);
    expect(init?.headers).toEqual({ "content-type": "application/json", authorization: "Bearer t" });
    expect(JSON.parse(String(init?.body))).toEqual({ ops: [{ op: "PATCH", table: "db_row", id: "r1", data: { title: "x" } }] });
    expect(complete).toHaveBeenCalledOnce();
  });
});

describe("negative", () => {
  it.each([400, 401, 403, 422, 500])("keeps the transaction queued on %i, so it is retried", async (status) => {
    const { db, complete } = queue([{ op: "PUT", table: "db_row", id: "r1" }]);
    await expect(pageConnector({ origin, token: "t", fetchImpl: reply(status) }).uploadData(db)).rejects.toThrow(`upload failed with ${status}`);
    expect(complete).not.toHaveBeenCalled();
  });

  it("refuses an origin with a path or no scheme, and an empty token", () => {
    for (const bad of ["localhost:4331", `${origin}/`, `${origin}/app`, "ftp://x"]) expect(() => pageConnector({ origin: bad, token: "t" })).toThrow("origin must be");
    expect(() => pageConnector({ origin, token: "" })).toThrow("a token is required");
  });
});

describe("edge cases", () => {
  it("does nothing when the queue is empty", async () => {
    const fetchImpl = reply(200);
    await pageConnector({ origin, token: "t", fetchImpl }).uploadData(queue(null).db);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats other 2xx statuses as failures: only a 200 completes a transaction", async () => {
    const { db, complete } = queue([{ op: "DELETE", table: "db_row", id: "r1" }]);
    await expect(pageConnector({ origin, token: "t", fetchImpl: reply(204) }).uploadData(db)).rejects.toThrow("upload failed with 204");
    expect(complete).not.toHaveBeenCalled();
  });
});

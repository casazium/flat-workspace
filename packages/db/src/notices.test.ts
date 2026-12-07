import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { ACCESS_CHANNEL, MAX_NOTICE_BYTES, noticePayloads, notifyAccess, parseNotice } from "./notices.ts";
import { testDatabase } from "./testing.ts";

const db = await testDatabase(undefined, { migrated: false });
afterAll(() => db.drop());

/** Listens on the channel from its own connection, and returns what arrives. */
async function listen(): Promise<{ received: string[]; stop: () => Promise<void> }> {
  const client = new pg.Client({ connectionString: db.url });
  await client.connect();
  const received: string[] = [];
  client.on("notification", (n) => n.channel === ACCESS_CHANNEL && received.push(n.payload ?? ""));
  await client.query(`LISTEN ${ACCESS_CHANNEL}`);
  return { received, stop: () => client.end() };
}
const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("positive", () => {
  it("writes users, pages and a workspace as short payloads that read back", () => {
    for (const notice of [{ users: ["u_1", "u_2"] }, { pages: ["p_1"] }, { workspace: "w_1" }]) {
      const payloads = noticePayloads(notice);
      expect(payloads).toHaveLength(1);
      expect(parseNotice(payloads[0])).toEqual(notice);
    }
    expect(noticePayloads({ users: ["u_1"] })).toEqual(['{"u":["u_1"]}']);
  });

  it("is delivered when the transaction commits, and not when it rolls back", async () => {
    const listener = await listen();
    try {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        await notifyAccess(client, { users: ["u_rolled_back"] });
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await notifyAccess(client, { pages: ["p_committed"] });
        await new Promise((r) => setTimeout(r, 50));
        expect(listener.received).toEqual([]);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      await until(() => listener.received.length > 0);
      expect(listener.received.map((p) => parseNotice(p))).toEqual([{ pages: ["p_committed"] }]);
    } finally {
      await listener.stop();
    }
  });
});

describe("negative", () => {
  it("refuses to send something that isn't an id", () => {
    for (const bad of ["", "two words", "x".repeat(201)]) {
      expect(() => noticePayloads({ users: [bad] }), bad).toThrow(RangeError);
      expect(() => noticePayloads({ workspace: bad }), bad).toThrow(RangeError);
    }
    expect(() => noticePayloads({ pages: [42 as unknown as string] })).toThrow(RangeError);
  });

  it("reads nothing from a payload that isn't a notice", () => {
    for (const bad of [undefined, "", "not json", "null", "[]", '"u"', "{}", '{"u":[],"p":[]}', '{"u":[]}', '{"u":"u_1"}', '{"u":[1]}', '{"u":["a b"]}', '{"w":["w_1"]}', '{"w":""}', '{"x":["u_1"]}']) {
      expect(parseNotice(bad), String(bad)).toBeNull();
    }
  });
});

describe("edge cases", () => {
  it("needs no notice for an empty list, and sends each id once", () => {
    expect(noticePayloads({ users: [] })).toEqual([]);
    expect(noticePayloads({ pages: ["p_1", "p_1", "p_2"] })).toEqual(['{"p":["p_1","p_2"]}']);
  });

  it("splits a long list into payloads under the limit, keeping every id once and in order", () => {
    const ids = Array.from({ length: 500 }, (_, i) => `u_${"é".repeat(60)}_${i}`);
    const payloads = noticePayloads({ users: ids });
    expect(payloads.length).toBeGreaterThan(1);
    for (const p of payloads) expect(Buffer.byteLength(p, "utf8")).toBeLessThanOrEqual(MAX_NOTICE_BYTES);
    expect(payloads.flatMap((p) => (parseNotice(p) as { users: string[] }).users)).toEqual(ids);
  });

  it("fits the longest id alone, and Postgres accepts every payload of a long list", async () => {
    const long = "x".repeat(200);
    expect(noticePayloads({ workspace: long })).toHaveLength(1);
    const listener = await listen();
    try {
      const ids = Array.from({ length: 200 }, (_, i) => `${"p".repeat(190)}${String(i).padStart(4, "0")}`);
      await notifyAccess(db.pool, { pages: ids });
      const expected = noticePayloads({ pages: ids }).length;
      await until(() => listener.received.length === expected);
      expect(listener.received.flatMap((p) => (parseNotice(p) as { pages: string[] }).pages)).toEqual(ids);
    } finally {
      await listener.stop();
    }
  });
});

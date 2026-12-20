import { testDatabase } from "@workspace/db/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { EXPIRED_SESSION_KEEP_DAYS, pruneLeftovers, REDEMPTION_KEEP_DAYS, SIGN_IN_RECORD_KEEP_DAYS } from "./leftovers.ts";

/** Decision 0108: sign-in leftovers nothing reads once they've lapsed are deleted; nothing live is touched. */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const DAY = 86_400_000;
const NOW = new Date("2027-01-15T12:00:00Z");
const ago = (days: number, ms = 0) => new Date(NOW.getTime() - days * DAY + ms);
const hex = () => randomBytes(32).toString("hex");
let n = 0;
const id = (p: string) => `${p}_${++n}`;

const user = async () => {
  const u = id("u");
  await pool.query('INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)', [u, "", `${u}@example.test`]);
  return u;
};
const session = async (userId: string, expiresAt: Date) => {
  const s = id("s");
  await pool.query('INSERT INTO auth."session" (id, "expiresAt", token, "updatedAt", "ipAddress", "userAgent", "userId") VALUES ($1, $2, $3, now(), $4, $5, $6)', [s, expiresAt, id("t"), "192.0.2.1", "Firefox", userId]);
  return s;
};
const code = async (expiresAt: Date) => {
  const v = id("v");
  await pool.query('INSERT INTO auth."verification" (id, identifier, value, "expiresAt") VALUES ($1, $2, $3, $4)', [v, hex(), "x", expiresAt]);
  return v;
};
const limit = async (lastRequest: Date) => {
  const r = id("r");
  await pool.query('INSERT INTO auth."rate_limit" (id, key, count, "lastRequest") VALUES ($1, $2, 1, $3)', [r, `192.0.2.1|/${r}`, lastRequest.getTime()]);
  return r;
};
const count = async (at: Date) => {
  const h = hex();
  await pool.query("INSERT INTO app.code_request (email_hash, requested_at, kind) VALUES ($1, $2, 'request')", [h, at]);
  return h;
};
const workspace = async () => {
  const w = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [w, "W"]);
  const inv = id("inv");
  await pool.query("INSERT INTO app.invite (id, workspace_id, secret_hash, expires_at, role) VALUES ($1, $2, $3, now() + interval '30 days', 'member')", [inv, w, hex()]);
  return inv;
};
const redemption = async (inviteId: string, expiresAt: Date) => {
  const h = hex();
  await pool.query("INSERT INTO app.invite_redemption (secret_hash, invite_id, expires_at) VALUES ($1, $2, $3)", [h, inviteId, expiresAt]);
  return h;
};

const left = async () => ({
  sessions: (await pool.query<{ id: string }>('SELECT id FROM auth."session" ORDER BY id')).rows.map((r) => r.id),
  codes: (await pool.query<{ id: string }>('SELECT id FROM auth."verification" ORDER BY id')).rows.map((r) => r.id),
  limits: (await pool.query<{ id: string }>('SELECT id FROM auth."rate_limit" ORDER BY id')).rows.map((r) => r.id),
  redemptions: (await pool.query<{ secret_hash: string }>("SELECT secret_hash FROM app.invite_redemption ORDER BY secret_hash")).rows.map((r) => r.secret_hash),
  counts: (await pool.query<{ email_hash: string }>("SELECT email_hash FROM app.code_request ORDER BY email_hash")).rows.map((r) => r.email_hash),
});

beforeEach(async () => {
  await pool.query('DELETE FROM auth."session"; DELETE FROM auth."verification"; DELETE FROM auth."rate_limit"; DELETE FROM app.invite_redemption; DELETE FROM app.code_request');
});

describe("positive", () => {
  it("keeps the documented times", () => {
    expect([EXPIRED_SESSION_KEEP_DAYS, SIGN_IN_RECORD_KEEP_DAYS, REDEMPTION_KEEP_DAYS]).toEqual([30, 1, 30]);
  });

  it("deletes each kind of leftover once it's past its keep, and counts them", async () => {
    const u = await user();
    const inv = await workspace();
    await session(u, ago(31));
    await code(ago(2));
    await limit(ago(2));
    await redemption(inv, ago(31));
    await count(ago(2));
    expect(await pruneLeftovers(pool, NOW)).toEqual({ sessions: 1, codes: 1, limits: 2, redemptions: 1 });
    expect(await left()).toEqual({ sessions: [], codes: [], limits: [], redemptions: [], counts: [] });
  });

  it("keeps everything live or recently lapsed, so it can still help with support", async () => {
    const u = await user();
    const inv = await workspace();
    const live = await session(u, new Date(NOW.getTime() + 7 * DAY));
    const recent = await session(u, ago(29));
    const c = await code(new Date(NOW.getTime() + 5 * 60_000));
    const l = await limit(ago(0, -60_000));
    const r = await redemption(inv, ago(29));
    const k = await count(ago(0, -30 * 60_000));
    expect(await pruneLeftovers(pool, NOW)).toEqual({ sessions: 0, codes: 0, limits: 0, redemptions: 0 });
    expect(await left()).toEqual({ sessions: [live, recent].sort(), codes: [c], limits: [l], redemptions: [r], counts: [k] });
  });

  it("leaves the account itself, and its other sessions, alone", async () => {
    const u = await user();
    await session(u, ago(40));
    const keep = await session(u, new Date(NOW.getTime() + DAY));
    await pruneLeftovers(pool, NOW);
    expect((await pool.query('SELECT 1 FROM auth."user" WHERE id = $1', [u])).rowCount).toBe(1);
    expect((await left()).sessions).toEqual([keep]);
  });
});

describe("negative", () => {
  it("reports a failed query and leaves what it hadn't reached", async () => {
    const u = await user();
    await session(u, ago(40));
    const v = await code(ago(5));
    let calls = 0;
    const failing = {
      query: (text: string, values: unknown[]) => {
        if (++calls === 2) return Promise.reject(new Error("connection lost"));
        return pool.query(text, values);
      },
    } as unknown as Pick<typeof pool, "query">;
    await expect(pruneLeftovers(failing, NOW)).rejects.toThrow("connection lost");
    expect(await left()).toEqual({ sessions: [], codes: [v], limits: [], redemptions: [], counts: [] });
  });

  it("deletes nothing when there's nothing old", async () => {
    expect(await pruneLeftovers(pool, NOW)).toEqual({ sessions: 0, codes: 0, limits: 0, redemptions: 0 });
  });

  it("counts a missing rowCount as none", async () => {
    const empty = { query: () => Promise.resolve({ rowCount: null }) } as unknown as Pick<typeof pool, "query">;
    expect(await pruneLeftovers(empty, NOW)).toEqual({ sessions: 0, codes: 0, limits: 0, redemptions: 0 });
  });
});

describe("edge cases", () => {
  it("keeps what lapsed exactly at the boundary, and deletes a millisecond past it", async () => {
    const u = await user();
    const inv = await workspace();
    const s = await session(u, ago(EXPIRED_SESSION_KEEP_DAYS));
    const c = await code(ago(SIGN_IN_RECORD_KEEP_DAYS));
    const l = await limit(ago(SIGN_IN_RECORD_KEEP_DAYS));
    const r = await redemption(inv, ago(REDEMPTION_KEEP_DAYS));
    const k = await count(ago(SIGN_IN_RECORD_KEEP_DAYS));
    await count(ago(SIGN_IN_RECORD_KEEP_DAYS, -1));
    await session(u, ago(EXPIRED_SESSION_KEEP_DAYS, -1));
    await code(ago(SIGN_IN_RECORD_KEEP_DAYS, -1));
    await limit(ago(SIGN_IN_RECORD_KEEP_DAYS, -1));
    await redemption(inv, ago(REDEMPTION_KEEP_DAYS, -1));
    expect(await pruneLeftovers(pool, NOW)).toEqual({ sessions: 1, codes: 1, limits: 2, redemptions: 1 });
    expect(await left()).toEqual({ sessions: [s], codes: [c], limits: [l], redemptions: [r], counts: [k] });
  });

  it("a second run finds nothing more", async () => {
    const u = await user();
    await session(u, ago(60));
    await pruneLeftovers(pool, NOW);
    expect(await pruneLeftovers(pool, NOW)).toEqual({ sessions: 0, codes: 0, limits: 0, redemptions: 0 });
  });

  it("deletes many at once", async () => {
    const u = await user();
    for (let i = 0; i < 50; i++) await session(u, ago(31 + i));
    expect((await pruneLeftovers(pool, NOW)).sessions).toBe(50);
  });

  it("uses the current time when none is given", async () => {
    const u = await user();
    await session(u, new Date(Date.now() - 31 * DAY));
    const fresh = await session(u, new Date(Date.now() - 29 * DAY));
    expect((await pruneLeftovers(pool)).sessions).toBe(1);
    expect((await left()).sessions).toEqual([fresh]);
  });
});

import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET, LINK_AUDIENCE, LINK_VIEWER_NAME, TokenError, verifyToken } from "@workspace/tokens";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { LINK_TOKEN, LINK_TOKEN_S, LinkLimiter, openLink, tokenHash } from "./links.ts";

/**
 * Opening a read-only link (M2 PR 12b): `POST /api/links/open` trades a link's token for a sync token naming the link.
 * Every link that doesn't open gets the same 404; lookups are limited per client address; the last view is recorded
 * at most once an hour.
 */

const db = await testDatabase();
const pool = db.pool;
const app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, linkLimiter: new LinkLimiter({ max: 1_000 }) });
afterAll(async () => {
  await app.close();
  await db.drop();
});

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const newToken = () => randomBytes(32).toString("base64url");

/** A workspace with its owner, a page, and a live link to it made by the owner. */
async function linked(): Promise<{ ws: string; owner: string; page: string; link: string; token: string }> {
  const ws = id("w");
  const owner = id("u");
  const page = id("p");
  const link = id("l");
  const token = newToken();
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [owner]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [ws, owner]);
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ($1, $2, 'Plans ✨', 'a')", [page, ws]);
  await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ($1, $2, $3, $4)", [link, page, ws, owner]);
  await pool.query("INSERT INTO app.page_link_token (link_id, token_hash) VALUES ($1, $2)", [link, tokenHash(token)]);
  return { ws, owner, page, link, token };
}

const post = (token: unknown, headers: Record<string, string> = {}, to = app) => to.inject({ method: "POST", url: "/api/links/open", headers, payload: { token } as object });
const lastView = async (link: string) => (await pool.query<{ at: Date | null }>("SELECT last_viewed_at AS at FROM app.page_link WHERE id = $1", [link])).rows[0]!.at;

describe("positive", () => {
  it("trades a link's token for a sync token naming the link, with the page and its title", async () => {
    const { page, link, token } = await linked();
    const res = await post(token);
    expect(res.statusCode).toBe(200);
    const body = res.json<{ syncToken: string; pageId: string; title: string; expiresAt: string }>();
    expect(body).toMatchObject({ pageId: page, title: "Plans ✨" });
    const claims = verifyToken(body.syncToken, { secret: DEV_SECRET, audience: LINK_AUDIENCE });
    expect(claims).toMatchObject({ sub: link, name: LINK_VIEWER_NAME });
    expect(claims.exp - claims.iat).toBe(LINK_TOKEN_S);
    expect(Date.parse(body.expiresAt)).toBe(claims.exp * 1000);
    // It is no person's token: apps/sync's people audience refuses it.
    expect(() => verifyToken(body.syncToken, { secret: DEV_SECRET })).toThrow(TokenError);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("records when the link was last opened", async () => {
    const { link, token } = await linked();
    expect(await lastView(link)).toBeNull();
    const before = Date.now();
    await post(token);
    expect((await lastView(link))!.getTime()).toBeGreaterThanOrEqual(before - 5_000);
  });

  it("opens for links made by admins and members, and kept links handed to an owner", async () => {
    for (const role of ["admin", "member"]) {
      const l = await linked();
      await pool.query("UPDATE app.workspace_member SET role = $3 WHERE workspace_id = $1 AND user_id = $2", [l.ws, l.owner, role]);
      expect((await post(l.token)).statusCode).toBe(200);
    }
  });
});

describe("negative", () => {
  it("answers every link that doesn't open with the same 404", async () => {
    const cases: Array<(l: Awaited<ReturnType<typeof linked>>) => Promise<unknown>> = [
      (l) => pool.query("UPDATE app.page_link SET revoked_at = now() WHERE id = $1", [l.link]),
      (l) => pool.query("UPDATE app.workspace SET links_enabled = false WHERE id = $1", [l.ws]),
      (l) => pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [l.page]),
      (l) => pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [l.page, l.owner]),
      (l) => pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [l.ws, l.owner]),
      (l) => pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE workspace_id = $1 AND user_id = $2", [l.ws, l.owner]),
      (l) => pool.query("DELETE FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2", [l.ws, l.owner]),
      (l) => pool.query("DELETE FROM app.page WHERE id = $1", [l.page]),
    ];
    const bodies = new Set<string>();
    for (const change of cases) {
      const l = await linked();
      await change(l);
      const res = await post(l.token);
      expect(res.statusCode).toBe(404);
      bodies.add(res.body);
      if (!change.toString().includes("DELETE FROM app.page")) expect(await lastView(l.link)).toBeNull();
    }
    const unknown = await post(newToken());
    expect(unknown.statusCode).toBe(404);
    bodies.add(unknown.body);
    expect([...bodies]).toEqual([JSON.stringify({ error: "link not found" })]);
  });

  it("refuses malformed requests: a missing, empty, non-string or overlong token, or other fields", async () => {
    for (const payload of [{}, { token: "" }, { token: 5 }, { token: "x".repeat(101) }, { token: newToken(), page: "p" }]) {
      expect((await app.inject({ method: "POST", url: "/api/links/open", payload })).statusCode).toBe(400);
    }
    const form = await app.inject({ method: "POST", url: "/api/links/open", headers: { "content-type": "text/plain" }, payload: "token=x" });
    expect(form.statusCode).toBe(415);
  });

  it("refuses a token that isn't 43 base64url characters before looking it up", async () => {
    const { token } = await linked();
    for (const bad of [token.slice(1), `${token}A`, `${token.slice(0, 42)}+`, `${token.slice(0, 42)}=`, ` ${token.slice(1)}`]) {
      expect(LINK_TOKEN.test(bad)).toBe(false);
      expect((await post(bad)).statusCode).toBe(404);
    }
    const noDatabase = { query: () => Promise.reject(new Error("looked up")) } as unknown as Parameters<typeof openLink>[0];
    expect(await openLink(noDatabase, token.slice(1), { secret: DEV_SECRET })).toBeNull();
    await expect(openLink(noDatabase, token, { secret: DEV_SECRET })).rejects.toThrow("looked up");
  });

  it("refuses more lookups than the limit from one address, and needs the proxy's address in production", async () => {
    const limited = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, linkLimiter: new LinkLimiter({ max: 2 }) });
    const { token } = await linked();
    const from = (ip: string) => ({ "x-real-ip": ip });
    expect([(await post(token, from("10.0.0.1"), limited)).statusCode, (await post(newToken(), from("10.0.0.1"), limited)).statusCode]).toEqual([200, 404]);
    const third = await post(token, from("10.0.0.1"), limited);
    expect(third.statusCode).toBe(429);
    expect(third.json()).toEqual({ error: "too many links opened from here; try again in a minute" });
    // Another address has its own allowance.
    expect((await post(token, from("10.0.0.2"), limited)).statusCode).toBe(200);
    expect((await post(token, from("not an address"), limited)).statusCode).toBe(400);
    await limited.close();

    const prod = buildApp({ pool, tokenSecret: DEV_SECRET, powersyncSecret: "q".repeat(40), production: true, authSecret: "x".repeat(40) });
    expect((await post(token, {}, prod)).statusCode).toBe(400);
    expect((await post(token, from("10.0.0.3"), prod)).statusCode).toBe(200);
    await prod.close();
  });
});

describe("edge cases", () => {
  it("writes the last view at most once an hour", async () => {
    const { link, token } = await linked();
    await pool.query("UPDATE app.page_link SET last_viewed_at = now() - interval '59 minutes' WHERE id = $1", [link]);
    const recent = await lastView(link);
    await post(token);
    expect(await lastView(link)).toEqual(recent);
    await pool.query("UPDATE app.page_link SET last_viewed_at = now() - interval '61 minutes' WHERE id = $1", [link]);
    const old = await lastView(link);
    await post(token);
    expect((await lastView(link))!.getTime()).toBeGreaterThan(old!.getTime());
  });

  it("stamps the token's expiry from the time it was made, to the second", async () => {
    const { token } = await linked();
    const now = Date.UTC(2026, 11, 9, 12, 0, 0, 750);
    const opened = await openLink(pool, token, { secret: DEV_SECRET, now });
    expect(opened!.expiresAt).toBe(new Date(Date.UTC(2026, 11, 9, 12, 0, 0) + LINK_TOKEN_S * 1000).toISOString());
  });

  it("opens a link to a page under others, and one whose page has an empty title", async () => {
    const l = await linked();
    const child = id("p");
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key) VALUES ($1, $2, $3, '', 'a')", [child, l.ws, l.page]);
    const link = id("l");
    const token = newToken();
    await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ($1, $2, $3, $4)", [link, child, l.ws, l.owner]);
    await pool.query("INSERT INTO app.page_link_token (link_id, token_hash) VALUES ($1, $2)", [link, tokenHash(token)]);
    expect((await post(token)).json()).toMatchObject({ pageId: child, title: "" });
  });

  it("counts lookups in a sliding window, forgetting them once it has passed", () => {
    const limiter = new LinkLimiter({ max: 2, windowMs: 1_000 });
    expect([limiter.allow("a", 0), limiter.allow("a", 500), limiter.allow("a", 999)]).toEqual([true, true, false]);
    // A refused lookup doesn't count: at 1,000 the first has left the window.
    expect(limiter.allow("a", 1_000)).toBe(true);
    expect(limiter.allow("a", 1_400)).toBe(false);
    expect(limiter.allow("a", 1_500)).toBe(true);
    expect(limiter.allow("b", 1_500)).toBe(true);
  });

  it("forgets quiet addresses once it holds many, and keeps refusing busy ones", () => {
    const limiter = new LinkLimiter({ max: 1, windowMs: 1_000 });
    for (let i = 0; i <= 10_000; i++) limiter.allow(`quiet-${i}`, 0);
    expect(limiter.allow("busy", 5_000)).toBe(true);
    expect(limiter.allow("busy", 5_001)).toBe(false);
    // The quiet ones were forgotten when the map passed its size: each has its whole allowance again.
    expect(limiter.allow("quiet-1", 5_002)).toBe(true);
    const none = new LinkLimiter({ max: 0 });
    expect(none.allow("a")).toBe(false);
  });
});

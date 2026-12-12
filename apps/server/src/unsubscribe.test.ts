import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { DEV_AUTH_SECRET } from "./config.ts";
import { readUnsubscribeToken, UNSUBSCRIBE_PATH, unsubscribeToken, unsubscribeUrl } from "./unsubscribe.ts";
import { setEmail } from "./upload/notifications.ts";

/** The unsubscribe link in notification emails (M5 PR 3; decision 0067), as a mail app and a person use it: no session. */
const db = await testDatabase();
const pool = db.pool;
let app: FastifyInstance;
const ADA = { userId: "u_ada", workspaceId: "w_1" };
beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false });
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_1', 'Ada & <Co>'), ('w_2', 'Two')");
  for (const u of ["u_ada", "u_ben"]) await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
});
afterAll(async () => {
  await app.close();
  await db.drop();
});
beforeEach(() => pool.query("DELETE FROM app.notification_setting"));

const link = (who = ADA, secret = DEV_AUTH_SECRET) => unsubscribeUrl("", secret, who);
const settings = async () => (await pool.query<{ id: string; email: boolean }>("SELECT id, email FROM app.notification_setting ORDER BY id")).rows;
const FORM = { "content-type": "application/x-www-form-urlencoded" };

describe("positive", () => {
  it("turns that person's email off for that workspace, from a mail app's one click", async () => {
    const res = await app.inject({ method: "POST", url: link(), headers: FORM, payload: "List-Unsubscribe=One-Click" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("Emails stopped");
    expect(await settings()).toEqual([{ id: "u_ada:w_1", email: false }]);
  });

  it("shows a person a button that posts to the same address", async () => {
    const res = await app.inject({ method: "GET", url: link() });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.body).toContain('<form method="post"><button type="submit">Stop emails</button></form>');
    expect(res.headers).toMatchObject({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
    expect(res.headers["content-security-policy"]).toContain("form-action 'self'");
  });

  it("reads back who a token is for", () => {
    expect(readUnsubscribeToken("s", unsubscribeToken("s", ADA))).toEqual(ADA);
  });
});

describe("negative", () => {
  it("changes nothing when it's only opened, as a mail scanner does", async () => {
    for (const method of ["GET", "HEAD"] as const) await app.inject({ method, url: link() });
    expect(await settings()).toEqual([]);
  });

  it("refuses a token that is forged, changed, cut or signed with another secret", async () => {
    const good = unsubscribeToken(DEV_AUTH_SECRET, ADA);
    const other = unsubscribeToken(DEV_AUTH_SECRET, { userId: "u_ben", workspaceId: "w_1" });
    const [, , signature] = good.split(".");
    const bad = ["x", "", "..", good.slice(0, -1), `${good}A`, `${other.split(".").slice(0, 2).join(".")}.${signature}`, unsubscribeToken("another", ADA), [good.split(".")[1], good.split(".")[0], signature].join(".")];
    for (const t of bad) {
      for (const method of ["GET", "POST"] as const) expect((await app.inject({ method, url: `${UNSUBSCRIBE_PATH}?t=${t}` })).statusCode, `${method} ${t}`).toBe(404);
    }
    expect(await settings()).toEqual([]);
    expect((await app.inject({ method: "POST", url: UNSUBSCRIBE_PATH })).statusCode).toBe(400);
  });

  it("refuses a body too large to be a mail app's", async () => {
    expect((await app.inject({ method: "POST", url: link(), headers: FORM, payload: "x".repeat(5000) })).statusCode).toBe(413);
    expect(await settings()).toEqual([]);
  });

  it("still refuses forms everywhere else", async () => {
    expect((await app.inject({ method: "POST", url: "/api/sync/upload", headers: FORM, payload: "a=b" })).statusCode).toBe(415);
  });
});

describe("edge cases", () => {
  it("takes multipart, an unknown type, no body, parameters a mail service adds, and a second click", async () => {
    const tries = [
      { headers: { "content-type": "multipart/form-data; boundary=x" }, payload: '--x\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--x--' },
      { headers: { "content-type": "text/whatever" }, payload: "hm" },
      { headers: { "content-type": "application/json" }, payload: "{not json" },
      {},
    ];
    for (const t of tries) expect((await app.inject({ method: "POST", url: `${link()}&utm_source=mail`, ...t })).statusCode).toBe(200);
    expect(await settings()).toEqual([{ id: "u_ada:w_1", email: false }]);
  });

  it("escapes the workspace's name", async () => {
    expect((await app.inject({ method: "GET", url: link() })).body).toContain("Ada &amp; &lt;Co&gt;");
  });

  it("says the link doesn't work once the person or the workspace is gone", async () => {
    for (const who of [{ userId: "u_gone", workspaceId: "w_1" }, { userId: "u_ada", workspaceId: "w_gone" }]) expect((await app.inject({ method: "POST", url: link(who) })).statusCode).toBe(404);
  });

  it("carries ids with any characters", () => {
    const odd = { userId: "zoë.ü:1", workspaceId: "w/…" };
    expect(readUnsubscribeToken("s", unsubscribeToken("s", odd))).toEqual(odd);
  });

  it("keeps a choice made before, and only moves the start when it's turned on again", async () => {
    const until = async () => (await pool.query<{ u: string }>("SELECT sent_until::text AS u FROM app.notification_email")).rows.map((r) => r.u);
    await setEmail(pool, "u_ada", "w_2", true);
    expect(await until()).toEqual([]);
    await setEmail(pool, "u_ada", "w_2", false);
    expect(await until()).toEqual([]);
    await setEmail(pool, "u_ada", "w_2", true);
    const [first] = await until();
    expect(first).toBeTruthy();
    await setEmail(pool, "u_ada", "w_2", true);
    expect(await until()).toEqual([first]);
  });
});

import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { PreviewFailed } from "./fetch.ts";
import { ANSWER_MS, MAX_URL_LENGTH, REQUESTS_PER_HOUR, takeRequest } from "./route.ts";

/**
 * `POST /api/link-preview` (M1b PR 3, decision 0074): who may ask, how often, and that every failure looks the same
 * from outside. The fetch is a fake here (fetch.test.ts tries the real one), so these tests reach no network.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const WS = "w_previews";
const ANSWER = 300;

type Fetch = (url: string, timeoutMs: number) => Promise<string>;
let fetcher: Fetch = async () => "A title";
const asked: Array<{ url: string; timeoutMs: number }> = [];
let app: FastifyInstance;
let off: FastifyInstance;

type Person = { ask: (body: unknown, at?: FastifyInstance) => Promise<LightMyRequestResponse>; id: string };
let count = 0;
async function signedIn(role: "owner" | "member" | "guest"): Promise<Person> {
  const n = ++count;
  const email = `previews${n}@example.test`;
  const jar = new Map<string, string>();
  const raw = async (url: string, payload: unknown, headers: Record<string, string> = {}, at = app) => {
    const h: Record<string, string> = { "x-real-ip": `10.9.0.${n}`, origin: ORIGIN, ...headers };
    if (jar.size > 0) h["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await at.inject({ method: "POST", url, headers: h, payload: payload as object });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, WS, { role });
  await raw("/api/invites/start", { invite: secret });
  await raw("/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await raw("/api/auth/sign-in/email-otp", { email, otp: code });
  expect((await raw("/api/invites/redeem", { terms: TERMS_VERSION, name: `Previewer ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { ask: (body, at = app) => raw("/api/link-preview", body, { "x-workspace-id": WS }, at), id };
}

let member: Person;
let guest: Person;
let viewer: Person;
const URL_ = "https://example.com/post";
const timed = async <T>(work: () => Promise<T>): Promise<[T, number]> => {
  const started = Date.now();
  const result = await work();
  return [result, Date.now() - started];
};

beforeAll(async () => {
  const fetch: Fetch = (url, timeoutMs) => {
    asked.push({ url, timeoutMs });
    return fetcher(url, timeoutMs);
  };
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, linkPreviews: { enabled: true, fetch, answerMs: ANSWER, maxAtOnce: 2 } });
  off = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, linkPreviews: { enabled: false, fetch } });
  await ensureWorkspace(pool, WS, "Previews");
  member = await signedIn("member");
  guest = await signedIn("guest");
  viewer = await signedIn("guest");
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('doc', $1, 'a', 'Doc'), ('other', $1, 'b', 'Other')", [WS]);
  for (const [who, level] of [
    [guest, "edit"],
    [viewer, "view"],
  ] as const) {
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('doc', $1, $2)", [who.id, level]);
    await pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key, kind) VALUES ($1 || ':doc', $1, 'doc', $2, $3, 'Doc', 'a', 'page')", [who.id, WS, level]);
  }
}, 60_000);
afterAll(async () => {
  await app.close();
  await off.close();
  await db.drop();
});
beforeEach(async () => {
  fetcher = async () => "A title";
  asked.length = 0;
  await pool.query("DELETE FROM app.link_preview_request");
});

describe("positive", () => {
  it("gives an editor the page's title as soon as it is read, never kept by a browser", async () => {
    const [res, took] = await timed(() => member.ask({ pageId: "doc", url: URL_ }));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ title: "A title" });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(took).toBeLessThan(ANSWER);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toBe(URL_);
    expect(asked[0]!.timeoutMs).toBeGreaterThan(0);
    expect(asked[0]!.timeoutMs).toBeLessThanOrEqual(ANSWER);
  });

  it("lets a guest who can edit the page ask", async () => {
    const res = await guest.ask({ pageId: "doc", url: URL_ });
    expect(res.json()).toEqual({ title: "A title" });
  });

  it("answers every fetch that fails with no title, once its time is up", async () => {
    fetcher = async () => Promise.reject(new PreviewFailed("address refused"));
    const [res, took] = await timed(() => member.ask({ pageId: "doc", url: "http://10.0.0.1/" }));
    expect(res.json()).toEqual({ title: null });
    expect(took).toBeGreaterThanOrEqual(ANSWER - 5);
  });
});

describe("negative", () => {
  it("is not there when previews are off", async () => {
    const res = await member.ask({ pageId: "doc", url: URL_ }, off);
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatch(/turned off/);
    expect(asked).toEqual([]);
  });

  it("refuses someone who can only view the page, or can't see it, before fetching or counting", async () => {
    expect((await viewer.ask({ pageId: "doc", url: URL_ })).statusCode).toBe(403);
    expect((await viewer.ask({ pageId: "other", url: URL_ })).statusCode).toBe(404);
    expect((await member.ask({ pageId: "nope", url: URL_ })).statusCode).toBe(404);
    expect(asked).toEqual([]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.link_preview_request")).rows[0].n).toBe(0);
  });

  it("refuses a request without a session", async () => {
    const res = await app.inject({ method: "POST", url: "/api/link-preview", headers: { origin: ORIGIN, "x-workspace-id": WS }, payload: { pageId: "doc", url: URL_ } });
    expect(res.statusCode).toBe(401);
  });

  it("refuses a body that isn't a page and an address", async () => {
    for (const body of [{}, { pageId: "doc" }, { url: URL_ }, { pageId: "", url: URL_ }, { pageId: "doc", url: "" }, { pageId: "doc", url: URL_, extra: 1 }, { pageId: 1, url: URL_ }, { pageId: "doc", url: "x".repeat(MAX_URL_LENGTH + 1) }]) {
      expect((await member.ask(body)).statusCode, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
    expect(asked).toEqual([]);
  });

  it(`refuses the request after ${REQUESTS_PER_HOUR} in an hour, failures included, and only for that person`, async () => {
    fetcher = async () => Promise.reject(new PreviewFailed("no title"));
    await pool.query("INSERT INTO app.link_preview_request (user_id) SELECT $1 FROM generate_series(1, $2)", [member.id, REQUESTS_PER_HOUR - 1]);
    expect((await member.ask({ pageId: "doc", url: URL_ })).json()).toEqual({ title: null });
    const refused = await member.ask({ pageId: "doc", url: URL_ });
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error).toMatch(/keeps its address/);
    expect(asked).toHaveLength(1);
    expect((await guest.ask({ pageId: "doc", url: URL_ })).statusCode).toBe(200);
  });
});

describe("edge cases", () => {
  it("answers a fetch refused at once and one that runs out of time at the same moment", async () => {
    fetcher = async () => Promise.reject(new PreviewFailed("address refused"));
    const [, quick] = await timed(() => member.ask({ pageId: "doc", url: URL_ }));
    fetcher = (_url, timeoutMs) => new Promise((_ok, fail) => setTimeout(() => fail(new PreviewFailed("timed out")), timeoutMs));
    const [, slow] = await timed(() => member.ask({ pageId: "doc", url: URL_ }));
    expect(quick).toBeGreaterThanOrEqual(ANSWER - 5);
    expect(slow).toBeGreaterThanOrEqual(ANSWER - 5);
    expect(Math.abs(slow - quick)).toBeLessThan(150);
    // A fetch that throws something unexpected is a failure like the others.
    fetcher = async () => Promise.reject(new TypeError("boom"));
    expect((await member.ask({ pageId: "doc", url: URL_ })).json()).toEqual({ title: null });
  });

  it("runs at most its number at once; one more is a failure like any other, without a fetch", async () => {
    const releases: Array<() => void> = [];
    fetcher = () => new Promise((ok) => releases.push(() => ok("Slow title")));
    const first = member.ask({ pageId: "doc", url: URL_ });
    const second = guest.ask({ pageId: "doc", url: URL_ });
    while (releases.length < 2) await new Promise((r) => setTimeout(r, 5));
    const [third, took] = await timed(() => member.ask({ pageId: "doc", url: URL_ }));
    expect(third.json()).toEqual({ title: null });
    expect(took).toBeGreaterThanOrEqual(ANSWER - 5);
    expect(asked).toHaveLength(2);
    for (const release of releases) release();
    expect((await first).json()).toEqual({ title: "Slow title" });
    expect((await second).json()).toEqual({ title: "Slow title" });
    // And once they're done, there's room again.
    fetcher = async () => "Again";
    expect((await member.ask({ pageId: "doc", url: URL_ })).json()).toEqual({ title: "Again" });
  });

  it("forgets requests older than an hour, anyone's, and counts the hour from each request", async () => {
    await pool.query("INSERT INTO app.link_preview_request (user_id, at) SELECT $1, now() - interval '61 minutes' FROM generate_series(1, $2)", [member.id, REQUESTS_PER_HOUR]);
    await pool.query("INSERT INTO app.link_preview_request (user_id, at) VALUES ($1, now() - interval '2 hours')", [guest.id]);
    expect((await member.ask({ pageId: "doc", url: URL_ })).statusCode).toBe(200);
    expect((await pool.query("SELECT user_id FROM app.link_preview_request")).rows).toEqual([{ user_id: member.id }]);
  });

  it("lets only one of two requests at once take a person's last request of the hour", async () => {
    await pool.query("INSERT INTO app.link_preview_request (user_id) SELECT $1 FROM generate_series(1, $2)", [member.id, REQUESTS_PER_HOUR - 1]);
    const taken = await Promise.all(Array.from({ length: 6 }, () => takeRequest(pool, member.id)));
    expect(taken.filter(Boolean)).toHaveLength(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.link_preview_request WHERE user_id = $1", [member.id])).rows[0].n).toBe(REQUESTS_PER_HOUR);
  });

  it("waits as long as a fetch may take by default", () => {
    expect(ANSWER_MS).toBe(5_000);
  });
});

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.ts";
import { createInvite } from "./invites.ts";
import { INACTIVE_RECIPIENT, INVALID_EMAIL, MailError, memoryTransport, type Transport } from "./mail.ts";
import { counted, limitMail, MAIL_WATCH_EVERY_MS, mailStatus, periodStart, refusedMail, roomForNotifications, watchMail, type MailLimit, type MailStatus } from "./mail-limit.ts";
import { sendNotificationMail } from "./notification-mail.ts";
import { ensureWorkspaceOn } from "./plans/testing.ts";
import { TERMS_VERSION } from "@workspace/schema/terms";

/** Email counted against its provider's limit (decision 0139). Time is moved by writing when things happened. */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());
beforeEach(async () => void (await pool.query("TRUNCATE meta.mail_count, meta.mail_alert")));

const MONTH: MailLimit = { count: 100, per: "month", resetsOn: null, hold: true };
const message = { to: "ann@example.test", subject: "S", text: "T" };
const failing = (error: unknown): Transport => ({ send: () => Promise.reject(error) });
const quiet = () => {};
const rows = async () => (await pool.query("SELECT kind, sent, refused, refusal FROM meta.mail_count ORDER BY day, kind")).rows;
/** `n` emails sent `daysAgo`, by the UTC date. */
const sent = (n: number, daysAgo = 0, kind = "notification") =>
  pool.query("INSERT INTO meta.mail_count (day, kind, sent, sent_at) VALUES ((now() AT TIME ZONE 'utc')::date - $1::int, $2, $3, now() - make_interval(days => $1)) ON CONFLICT (day, kind) DO UPDATE SET sent = EXCLUDED.sent", [daysAgo, kind, n]);
const level = async (limit: MailLimit = MONTH) => (await mailStatus(pool, limit)).used!.level;
const refuse = (error: unknown = new MailError("m", 422, 405)) => counted(failing(error), "code", pool, quiet).send(message).catch(() => {});
/** A watch, and what it emailed; `fail` makes the next emails fail. */
function watching(limit: MailLimit | null = MONTH) {
  const mails: Array<{ subject: string; text: string }> = [];
  const log: string[] = [];
  const state = { fail: false };
  const watch = watchMail({ pool, limit, log: (m) => void log.push(m), send: async (subject, text) => (state.fail ? Promise.reject(new Error("down")) : void mails.push({ subject, text })) });
  return { watch, mails, log, state };
}
const later = (hours: number) => pool.query("UPDATE meta.mail_alert SET again_at = again_at - make_interval(hours => $1)", [hours]);

describe("positive", () => {
  it("counts each email by what it is for, and passes it on as it is", async () => {
    const inner = memoryTransport();
    for (const kind of ["code", "notification", "code", "other"] as const) await counted(inner, kind, pool).send(message);
    expect(inner.sent).toEqual([message, message, message, message]);
    expect(await rows()).toEqual([{ kind: "code", sent: 2, refused: 0, refusal: null }, { kind: "notification", sent: 1, refused: 0, refusal: null }, { kind: "other", sent: 1, refused: 0, refusal: null }]);
    expect((await mailStatus(pool, MONTH)).used).toEqual({ sent: 4, limit: 100, per: "month", since: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), fixed: false, level: null, holding: false });
  });

  it("tells the operator as the limit comes near, as notifications start to wait, and when it's reached", async () => {
    const { watch, mails } = watching();
    await sent(69);
    expect(await watch.check()).toEqual([]);
    await sent(70);
    expect(await watch.check()).toEqual(["near"]);
    await sent(80);
    expect(await watch.check()).toEqual(["held"]);
    await sent(100);
    expect(await watch.check()).toEqual(["reached"]);
    expect(mails.map((m) => m.subject)).toEqual(["70% of the limit is used", "80% of the limit is used", "the limit is reached"]);
    expect(mails[0]!.text).toMatch(/sent 70 emails since \d{4}-\d\d-\d\d, and MAIL_LIMIT is 100 a month/);
    expect(mails[0]!.text).toContain("Nothing is being held back");
    expect(mails[1]!.text).toContain("Notification emails are waiting");
  });

  it("tells the operator of a refused code, with why, and whether codes go again", async () => {
    await refuse();
    const { watch, mails } = watching(null);
    expect(await watch.check()).toEqual(["refused"]);
    expect(mails[0]!.text).toContain("the provider answered 422, code 405");
    expect(mails[0]!.text).toContain("No code has been sent since");
    expect((await mailStatus(pool, null)).refused).toEqual({ at: expect.stringMatching(/^\d{4}-.*Z$/), why: "the provider answered 422, code 405", since: false });
    await counted(memoryTransport(), "code", pool).send(message);
    const after = (await mailStatus(pool, null)).refused!;
    expect(after.since).toBe(true);
    expect(refusedMail(after).text).toContain("Codes have been sent since.");
  });

  it("holds notification emails back near the limit, and sends them when there is room", async () => {
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_hold', 'Studio')");
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('ben', 'Ben', 'ben@example.test', true)`);
    await pool.query("INSERT INTO app.profile (user_id, name) VALUES ('ben', 'Ben')");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w_hold', 'ben', 'member')");
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p_hold', 'w_hold', 'a', 'Plan')");
    await pool.query("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, block_id, excerpt, told_at) VALUES ('ben', 'w_hold', 'p_hold', 'mention', 'b_1', 'Hello', now() - interval '20 minutes')");
    const mail = memoryTransport();
    const run = (limit: MailLimit | null) => sendNotificationMail({ pool, mail: counted(mail, "notification", pool), publicUrl: "https://app.test", secret: "s", limit });
    await sent(80, 0, "other");
    expect(await run(MONTH)).toEqual({ sent: 0, failed: 0 });
    // Nobody was claimed, so nothing waits on a retry or counts as a failure.
    expect((await pool.query("SELECT 1 FROM app.notification_email")).rowCount).toBe(0);
    await sent(79, 0, "other");
    expect(await run(MONTH)).toEqual({ sent: 1, failed: 0 });
    expect(mail.sent.map((m) => m.to)).toEqual(["ben@example.test"]);
    // That one was the 80th.
    expect(await level()).toBe("held");
  });

  it("shows how email is going to the operator's account, and to nobody else", async () => {
    const status: MailStatus = { used: { sent: 70, limit: 100, per: "month", since: "2026-11-23", fixed: false, level: "near", holding: false }, refused: null };
    const mail = memoryTransport();
    const asked = vi.fn(async () => status);
    const app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: "http://localhost:5173", mail, mailWatch: { email: "Ops@Example.test", status: asked } });
    await ensureWorkspaceOn(pool, "w_ops", "Ops");
    const account = async (email: string, ip: string) => {
      const { secret } = await createInvite(pool, "w_ops", { role: "member" });
      const headers: Record<string, string> = { origin: "http://localhost:5173", "x-real-ip": ip };
      const jar = new Map<string, string>();
      const call = async (method: "GET" | "POST", url: string, payload?: object) => {
        const res = await app.inject({ method, url, headers: { ...headers, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") }, ...(payload === undefined ? {} : { payload }) });
        for (const line of [res.headers["set-cookie"] ?? []].flat()) jar.set(line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).split(";")[0]!);
        return res;
      };
      await call("POST", "/api/invites/start", { invite: secret });
      await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
      await vi.waitFor(() => expect(mail.sent.at(-1)?.to).toBe(email));
      await call("POST", "/api/auth/sign-in/email-otp", { email, otp: /is (\d{8})/.exec(mail.sent.at(-1)!.text)![1] });
      await call("POST", "/api/invites/redeem", { name: "Someone", terms: TERMS_VERSION });
      return call("GET", "/api/account");
    };
    try {
      const mine = await account("ops@example.test", "10.9.0.1");
      expect(mine.json()).toMatchObject({ user: { email: "ops@example.test" }, mail: status });
      asked.mockClear();
      const theirs = await account("other@example.test", "10.9.0.2");
      expect(theirs.json()).toMatchObject({ user: { email: "other@example.test" } });
      expect(theirs.json()).not.toHaveProperty("mail");
      expect(asked).not.toHaveBeenCalled();
      // A count that can't be read leaves the account's answer whole, and says it is theirs to ask again.
      asked.mockRejectedValue(new Error("no table"));
      const still = await account("ops@example.test", "10.9.0.3");
      expect(still.statusCode).toBe(200);
      expect(still.json()).toMatchObject({ user: { email: "ops@example.test" }, mail: null });
    } finally {
      await app.close();
    }
  });
});

describe("negative", () => {
  it("counts a refusal without the provider's words, and still fails as it did", async () => {
    const error = new MailError("Postmark answered 422: ann@example.test is not allowed", 422, 405);
    await expect(counted(failing(error), "code", pool).send(message)).rejects.toBe(error);
    await refuse(new MailError("m", 500));
    expect(await rows()).toEqual([{ kind: "code", sent: 0, refused: 2, refusal: "the provider answered 500" }]);
    await refuse(new DOMException("ann@example.test timed out", "TimeoutError"));
    await refuse(new MailError("sign-in mail is off"));
    expect(await rows()).toEqual([{ kind: "code", sent: 0, refused: 4, refusal: "the provider didn't answer" }]);
    expect(JSON.stringify((await pool.query("SELECT * FROM meta.mail_count")).rows)).not.toContain("ann@");
  });

  it("doesn't take an address that is wrong or bounced for the provider refusing", async () => {
    for (const code of [INACTIVE_RECIPIENT, INVALID_EMAIL]) {
      const error = new MailError("m", 422, code);
      await expect(counted(failing(error), "code", pool).send(message)).rejects.toBe(error);
    }
    expect(await rows()).toEqual([]);
  });

  it("sends the email whether or not it can be counted, saying so in the log", async () => {
    const broken = { query: () => Promise.reject(new Error("database is down")) } as unknown as typeof pool;
    const inner = memoryTransport();
    const log = vi.fn();
    await counted(inner, "code", broken, log).send(message);
    expect(inner.sent).toHaveLength(1);
    const error = new MailError("m", 500);
    await expect(counted(failing(error), "code", broken, log).send(message)).rejects.toBe(error);
    expect(log.mock.calls).toEqual([["server: counting an email failed", expect.any(Error)], ["server: counting an email failed", expect.any(Error)]]);
    const spoken = vi.spyOn(console, "error").mockImplementation(() => {});
    await counted(inner, "code", broken).send(message);
    expect(spoken).toHaveBeenCalledTimes(1);
    spoken.mockRestore();
  });

  it("raises no alarm over a refused notification, which is tried again", async () => {
    await counted(failing(new MailError("m", 500)), "notification", pool).send(message).catch(() => {});
    expect((await mailStatus(pool, MONTH)).refused).toBeNull();
    expect(await watching().watch.check()).toEqual([]);
  });

  it("tries an alert that couldn't be emailed again an hour later, not at every look", async () => {
    await sent(100);
    const { watch, mails, log, state } = watching();
    state.fail = true;
    expect(await watch.check()).toEqual([]);
    expect(log).toContain("server: email: telling the operator failed");
    state.fail = false;
    expect(await watch.check()).toEqual([]);
    await later(1);
    expect(await watch.check()).toEqual(["reached"]);
    expect(mails).toHaveLength(1);
  });

  it("logs a look that fails, and goes on looking", async () => {
    vi.useFakeTimers();
    try {
      const log = vi.fn();
      const query = vi.fn(() => Promise.reject(new Error("database is down")));
      const watch = watchMail({ pool: { query } as unknown as typeof pool, limit: MONTH, send: async () => {}, log });
      watch.start();
      watch.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(log).toHaveBeenCalledWith("server: email: looking at the counts failed", expect.any(Error));
      await vi.advanceTimersByTimeAsync(MAIL_WATCH_EVERY_MS);
      expect(query).toHaveBeenCalledTimes(2);
      await watch.stop();
      await vi.advanceTimersByTimeAsync(MAIL_WATCH_EVERY_MS * 3);
      expect(query).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("edge cases", () => {
  it("changes at each boundary exactly, rounding a small limit's share up", async () => {
    for (const [n, expected] of [[0, null], [69, null], [70, "near"], [79, "near"], [80, "held"], [99, "held"], [100, "reached"], [250, "reached"]] as const) {
      await sent(n);
      expect(await level(), String(n)).toBe(expected);
    }
    const small: MailLimit = { count: 11, per: "month", resetsOn: null, hold: true };
    for (const [n, expected] of [[7, null], [8, "near"], [9, "held"], [11, "reached"]] as const) {
      await sent(n);
      expect(await level(small), String(n)).toBe(expected);
    }
  });

  it("counts the last 32 dates for a month, and only today's for a day", async () => {
    await sent(40, 31);
    await sent(100, 32);
    await sent(5, 1);
    await sent(3, 0);
    expect((await mailStatus(pool, MONTH)).used!.sent).toBe(48);
    expect((await mailStatus(pool, { ...MONTH, per: "day" })).used!.sent).toBe(3);
  });

  it("never holds anything back when that is off, or with no limit", async () => {
    await sent(100);
    const off = { ...MONTH, hold: false };
    expect(roomForNotifications(off)).toBeUndefined();
    expect(roomForNotifications(null)).toBeUndefined();
    expect((await mailStatus(pool, off)).used).toMatchObject({ level: "reached", holding: false });
    await sent(85);
    expect((await mailStatus(pool, off)).used).toMatchObject({ level: "near", holding: false });
    expect(await mailStatus(pool, null)).toEqual({ used: null, refused: null });
    // At the limit, with holding on, they still wait.
    expect(limitMail({ sent: 100, limit: 100, per: "day", since: "2026-12-24", fixed: true, level: "reached", holding: true }).text).toMatch(/sent 100 emails today[^]*may refuse more[^]*are waiting/);
  });

  it("tells once, across restarts and servers looking at once, then weekly while it lasts", async () => {
    await sent(75);
    const [a, b] = [watching(), watching()];
    const told = await Promise.all([a.watch.check(), b.watch.check()]);
    expect(told.flat()).toEqual(["near"]);
    expect(await watching().watch.check()).toEqual([]);
    await later(7 * 24 - 1);
    expect(await a.watch.check()).toEqual([]);
    await later(1);
    expect(await a.watch.check()).toEqual(["near"]);
  });

  it("tells again at once in a new day or month of the limit, and not twice in one", async () => {
    const [today, yesterday] = (await pool.query<{ d: string }>("SELECT to_char((now() AT TIME ZONE 'utc')::date - n, 'YYYY-MM-DD') AS d FROM generate_series(0, 1) n")).rows.map((r) => r.d);
    await sent(100);
    const { watch } = watching({ ...MONTH, per: "day" });
    expect(await watch.check()).toEqual(["reached"]);
    expect((await pool.query("SELECT about, period::text FROM meta.mail_alert ORDER BY about")).rows).toEqual(["held", "near", "reached"].map((about) => ({ about, period: today })));
    expect(await watch.check()).toEqual([]);
    await pool.query("UPDATE meta.mail_alert SET period = $1", [yesterday]);
    expect(await watch.check()).toEqual(["reached"]);
    expect(await watch.check()).toEqual([]);
  });

  it("starts a month on the provider's day, or on the last of a month too short for it", async () => {
    const start = async (resetsOn: number | null, today: string, per: "month" | "day" = "month") => (await pool.query<{ d: string }>(`SELECT to_char(${periodStart({ per, resetsOn }, `'${today}'::date`)}, 'YYYY-MM-DD') AS d`)).rows[0]!.d;
    for (const [day, today, expected] of [
      [15, "2026-12-14", "2026-11-15"], [15, "2026-12-15", "2026-12-15"], [15, "2026-12-16", "2026-12-15"], [15, "2027-01-02", "2026-12-15"], [1, "2026-12-01", "2026-12-01"],
      [31, "2026-12-30", "2026-11-30"], [31, "2027-02-28", "2027-02-28"], [31, "2027-02-27", "2027-01-31"], [31, "2028-02-28", "2028-01-31"], [31, "2027-03-01", "2027-02-28"], [30, "2028-02-29", "2028-02-29"],
    ] as const) expect(await start(day, today), `${day} on ${today}`).toBe(expected);
    expect(await start(null, "2026-12-24")).toBe("2026-11-23");
    expect(await start(null, "2026-12-24", "day")).toBe("2026-12-24");
  });

  it("counts from that day alone, for the warning and for what waits", async () => {
    const today = (await pool.query<{ d: number }>("SELECT extract(day FROM now() AT TIME ZONE 'utc')::int AS d")).rows[0]!.d;
    await sent(100, 1);
    await sent(5);
    const resets: MailLimit = { ...MONTH, resetsOn: today };
    expect((await mailStatus(pool, resets)).used).toMatchObject({ sent: 5, fixed: true, level: null });
    const room = async (limit: MailLimit) => (await pool.query<{ ok: boolean }>(`SELECT ${roomForNotifications(limit)} AS ok`)).rows[0]!.ok;
    expect(await room(resets)).toBe(true);
    expect(await room(MONTH)).toBe(false);
  });

  it("tells each owner after a restore, though the command holds its own connection as it sends", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mail-limit-"));
    try {
      const file = join(dir, "mail.jsonl");
      await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_restored', 'Restored')");
      for (const who of ["olu", "ona"]) {
        await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [who]);
        await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $1)", [who]);
        await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w_restored', $1, 'owner')", [who]);
      }
      const env = { ...process.env, NODE_ENV: "development", DATABASE_URL: db.url, MAIL_TRANSPORT: "file", MAIL_FILE: file, SERVER_MIGRATE: "false" };
      const { stdout } = await promisify(execFile)("node", ["src/admin/bin.ts", "tell-owners", "--restored-to", new Date().toISOString(), "--send"], { cwd: new URL("..", import.meta.url).pathname, env, timeout: 15_000 });
      const to = (await readFile(file, "utf8")).trim().split("\n").map((l) => (JSON.parse(l) as { to: string }).to);
      expect(to.filter((t) => /^(olu|ona)@/.test(t)).sort(), stdout).toEqual(["olu@example.test", "ona@example.test"]);
      expect((await rows()).find((r) => r.kind === "other")?.sent).toBe(to.length);
    } finally {
      await rm(dir, { recursive: true });
    }
  }, 20_000);

  it("doesn't tell of a lower level as the count comes down through it", async () => {
    await sent(100);
    const { watch } = watching();
    expect(await watch.check()).toEqual(["reached"]);
    for (const n of [90, 75, 10]) {
      await sent(n);
      expect(await watch.check(), String(n)).toEqual([]);
    }
  });

  it("forgets a refused code after a day, and tells of another only a day after the last", async () => {
    await refuse();
    const { watch } = watching();
    expect(await watch.check()).toEqual(["refused"]);
    await refuse();
    expect(await watch.check()).toEqual([]);
    await later(24);
    expect(await watch.check()).toEqual(["refused"]);
    await pool.query("UPDATE meta.mail_count SET refused_at = refused_at - interval '24 hours'");
    expect((await mailStatus(pool, MONTH)).refused).toBeNull();
  });

  it("tells of a refused code and a limit reached at one look, and looks once at a time", async () => {
    await refuse();
    await sent(100);
    const { watch, mails } = watching();
    const [first, second] = [watch.check(), watch.check()];
    expect(second).toBe(first);
    expect(await first).toEqual(["refused", "reached"]);
    expect(mails).toHaveLength(2);
    await watch.stop();
  });
});

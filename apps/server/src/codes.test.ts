import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { buildApp } from "./app.ts";
import { clientKey, codeCipher, GUESSES_PER_ADDRESS, INVITEES_PER_CLIENT, GUESSES_PER_CLIENT, MAILS_PER_ADDRESS, MAILS_PER_ADDRESS_IN_ALL, REQUESTS_PER_CLIENT } from "./codes.ts";
import { createInvite } from "./invites.ts";
import { memoryTransport } from "./mail.ts";
import { ensureWorkspaceOn } from "./plans/testing.ts";

/**
 * Sign-in codes (M7 PR 6e; docs/design/m7-6e-codes.md; decision 0095): a live code sent again rather than replaced,
 * stored encrypted, never outliving 10 minutes, and requests, wrong codes and mails counted per address and client.
 * Against a fresh Postgres database.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const SECRET = "c".repeat(40);
const mail = memoryTransport();
let app: FastifyInstance;
beforeAll(() => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, authSecret: SECRET });
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

let n = 0;
/** A client of its own: an IPv6 /48 no other test uses. */
const nextNet = () => `2001:db8:${(++n).toString(16)}`;
/** An address with an account, so codes for it are mailed. */
async function person(): Promise<string> {
  const email = `codes${++n}@example.test`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'C', $2, true)`, [`u_codes_${n}`, email]);
  return email;
}

/** A request from `ip`. */
async function call(ip: string, path: string, body: object): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url: `/api/auth${path}`, headers: { "x-real-ip": ip, origin: ORIGIN }, payload: body });
}
const ask = (ip: string, email: string) => call(ip, "/email-otp/send-verification-otp", { email, type: "sign-in" });
/** The cookie of an invite being redeemed, opened from `ip`. */
async function inviteFrom(ip: string): Promise<string> {
  await ensureWorkspaceOn(pool, "w_codes", "Codes");
  const { secret } = await createInvite(pool, "w_codes", { role: "member" });
  const res = await app.inject({ method: "POST", url: "/api/invites/start", headers: { "x-real-ip": ip, origin: ORIGIN }, payload: { invite: secret } });
  expect(res.statusCode).toBe(200);
  return (res.cookies as Array<{ name: string; value: string }>).map((c) => `${c.name}=${encodeURIComponent(c.value)}`).join("; ");
}
/** A code request from `ip` with an invite being redeemed. */
const askInvited = (ip: string, cookie: string, email: string) =>
  app.inject({ method: "POST", url: "/api/auth/email-otp/send-verification-otp", headers: { "x-real-ip": ip, origin: ORIGIN, cookie }, payload: { email, type: "sign-in" } });
/** `count` new addresses no account has. */
const strangers = (count: number) => Array.from({ length: count }, () => `new${++n}@example.test`);
const tryCode = (ip: string, email: string, otp: string) => call(ip, "/sign-in/email-otp", { email, otp });
const mails = (email: string) => mail.sent.filter((m) => m.to === email.toLowerCase());
const lastCode = (email: string) => /is (\d{8})/.exec(mails(email).at(-1)?.text ?? "")?.[1] ?? "";
const wrongFor = (code: string) => (code === "00000000" ? "11111111" : "00000000");

/** The code's row, found as Better Auth stores its identifier: a SHA-256 of it, in base64url. */
const identifier = (email: string) => createHash("sha256").update(`sign-in-otp-${email.toLowerCase()}`).digest("base64url");
async function row(email: string): Promise<{ value: string; createdAt: Date; expiresAt: Date } | undefined> {
  return (await pool.query('SELECT value, "createdAt", "expiresAt" FROM auth.verification WHERE identifier = $1', [identifier(email)])).rows[0];
}
const setRow = (email: string, set: string, values: unknown[] = []) => pool.query(`UPDATE auth.verification SET ${set} WHERE identifier = $1`, [identifier(email), ...values]);
// Counts across every address: hashes are keyed, so a test can't pick out its own. Each test waits for the tries it
// gives back, so none is left in flight for the next.
const counted = async (kind: string) => Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM app.code_request WHERE kind = $1", [kind])).rows[0]!.n);
const guesses = () => counted("guess");
const OURS = /^too many wrong codes for this address; try again in \d+ minutes$/;

describe("positive", () => {
  it("sends the live code again when someone else asks, from another computer, and the first mail's code still signs in", async () => {
    const email = await person();
    const mine = `${nextNet()}::1`;
    expect((await ask(mine, email)).statusCode).toBe(200);
    const code = lastCode(email);
    expect((await ask(`${nextNet()}::1`, email)).statusCode).toBe(200);
    expect(mails(email).map((m) => /is (\d{8})/.exec(m.text)![1])).toEqual([code, code]);
    expect((await tryCode(mine, email, code)).statusCode).toBe(200);
  });

  it("stores a code encrypted: the stored value is neither the code nor holds it", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const stored = (await row(email))!.value;
    expect(stored).toMatch(/^v1\.[A-Za-z0-9_-]+:0$/);
    expect(stored).not.toContain(lastCode(email));
    expect(await codeCipher(SECRET).decrypt(stored.slice(0, stored.lastIndexOf(":")))).toBe(lastCode(email));
  });

  it(`counts code requests per client: ${REQUESTS_PER_CLIENT} from one, then 429 with the minutes to wait; another is still served`, async () => {
    const email = await person();
    const net = nextNet();
    // Each from its own /64, which Better Auth's own limit counts apart, inside one /48, which ours counts as one.
    for (let i = 1; i <= REQUESTS_PER_CLIENT; i++) expect((await ask(`${net}:${i}::1`, email)).statusCode).toBe(200);
    const refused = await ask(`${net}:ff::1`, email);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toEqual({ error: "too many codes asked for this address; try again in 60 minutes" });
    expect(refused.headers["retry-after"]).toBe("3600");
    expect((await ask(`${nextNet()}::1`, email)).statusCode).toBe(200);
  });

  it(`counts wrong codes per client: ${GUESSES_PER_CLIENT} from one, then 429 before the code is checked; another may still sign in`, async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    const net = nextNet();
    for (let i = 1; i <= GUESSES_PER_CLIENT; i++) expect((await tryCode(`${net}:${i}::1`, email, wrongFor(code))).statusCode).toBe(400);
    const refused = await tryCode(`${net}:ff::1`, email, code);
    expect(refused.statusCode).toBe(429);
    expect(refused.json<{ error: string }>().error).toMatch(/^too many wrong codes for this address; try again in \d+ minutes$/);
    expect((await tryCode(`${nextNet()}::1`, email, code)).statusCode).toBe(200);
  });

  it("groups clients: IPv4 as is, IPv6 by its /48, and IPv4 written as IPv6 as IPv4", () => {
    expect(clientKey("203.0.113.9")).toBe("203.0.113.9");
    expect(clientKey("2001:db8:1:2::1")).toBe("2001:db8:1::/48");
    expect(clientKey("2001:0db8:0001:ffff:0:0:0:1")).toBe("2001:db8:1::/48");
    expect(clientKey("2001:DB8:1::")).toBe("2001:db8:1::/48");
    expect(clientKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(clientKey("::ffff:cb00:7109")).toBe("203.0.113.9");
    expect(clientKey("local")).toBe("local");
  });

  it(`counts wrong codes per address: ${GUESSES_PER_ADDRESS} from five clients, then 429 for every client, the right code too`, async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    for (let c = 0; c < GUESSES_PER_ADDRESS / GUESSES_PER_CLIENT; c++) {
      const net = nextNet();
      for (let i = 1; i <= GUESSES_PER_CLIENT; i++) expect((await tryCode(`${net}:${i}::1`, email, wrongFor(code))).statusCode).toBe(400);
    }
    const refused = await tryCode(`${nextNet()}::1`, email, code);
    expect(refused.statusCode).toBe(429);
    expect(refused.json<{ error: string }>().error).toMatch(OURS);
    expect(refused.headers["retry-after"]).toMatch(/^\d+$/);
  });

  it("takes the right code from a client after 5 wrong ones from it", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    const net = nextNet();
    for (let i = 1; i <= GUESSES_PER_CLIENT - 1; i++) expect((await tryCode(`${net}:${i}::1`, email, wrongFor(code))).statusCode).toBe(400);
    expect((await tryCode(`${net}:ff::1`, email, code)).statusCode).toBe(200);
  });

  it("counts a mail for an address without an account too, sending nothing, so answers take as long either way", async () => {
    const before = await counted("mail");
    expect((await ask(`${nextNet()}::1`, `nobody${++n}@example.test`)).statusCode).toBe(200);
    expect(await counted("mail")).toBe(before + 1);
    expect(mail.sent.filter((m) => m.to === `nobody${n}@example.test`)).toEqual([]);
  });
});

describe("positive, people joining by invite", () => {
  it(`mails codes to ${INVITEES_PER_CLIENT} new addresses an hour from one client holding an invite, then mails a new one nothing, answering alike`, async () => {
    const net = nextNet();
    const cookie = await inviteFrom(`${net}::1`);
    const emails = strangers(INVITEES_PER_CLIENT + 1);
    // Each from its own /64, which Better Auth's own limit counts apart, inside one /48, which ours counts as one.
    for (const [i, email] of emails.entries()) expect((await askInvited(`${net}:${i + 1}::1`, cookie, email)).statusCode).toBe(200);
    expect(emails.slice(0, -1).every((e) => mails(e).length === 1)).toBe(true);
    expect(mails(emails.at(-1)!)).toEqual([]);
    // One mailed already this hour is mailed again; another client with an invite mails a new address.
    expect((await askInvited(`${net}:ff::1`, cookie, emails[0]!)).statusCode).toBe(200);
    expect(mails(emails[0]!)).toHaveLength(2);
    const other = nextNet();
    const fresh = strangers(1)[0]!;
    expect((await askInvited(`${other}::1`, await inviteFrom(`${other}::1`), fresh)).statusCode).toBe(200);
    expect(mails(fresh)).toHaveLength(1);
  });
});

describe("negative", () => {
  it("counts an account's address like any other, but never leaves it unmailed, so a place taken says nothing", async () => {
    const net = nextNet();
    const cookie = await inviteFrom(`${net}::1`);
    const members = [await person(), await person()];
    expect((await askInvited(`${net}:1::1`, cookie, members[0]!)).statusCode).toBe(200);
    const emails = strangers(INVITEES_PER_CLIENT);
    for (const [i, email] of emails.entries()) await askInvited(`${net}:${i + 2}::1`, cookie, email);
    // The member took a place, as an address without an account would have: the last new address isn't mailed.
    expect(emails.slice(0, -1).every((e) => mails(e).length === 1)).toBe(true);
    expect(mails(emails.at(-1)!)).toEqual([]);
    // A member is mailed with the places gone.
    expect((await askInvited(`${net}:fe::1`, cookie, members[1]!)).statusCode).toBe(200);
    expect(mails(members[1]!)).toHaveLength(1);
    expect(mails(members[0]!)).toHaveLength(1);
  });

  it("reads anything it can't decrypt as no code, never throwing", async () => {
    const cipher = codeCipher(SECRET);
    const good = await cipher.encrypt("12345678");
    const flipped = `${good.slice(0, -2)}${good.at(-2) === "A" ? "B" : "A"}${good.at(-1)}`;
    const hashed = createHash("sha256").update("12345678").digest("base64url");
    for (const stored of ["", "v1.", "v2.abc", hashed, "v1.not base64!", good.slice(0, 20), flipped, await codeCipher("o".repeat(40)).encrypt("12345678"), null as unknown as string]) {
      await expect(cipher.decrypt(stored)).resolves.toBe("");
    }
    await expect(cipher.decrypt(good)).resolves.toBe("12345678");
  });

  it("answers a code stored hashed before the change as a wrong code, not a failure, and a request then makes a new one", async () => {
    const email = await person();
    const ip = `${nextNet()}::1`;
    await ask(ip, email);
    const code = lastCode(email);
    await setRow(email, "value = $2", [`${createHash("sha256").update(code).digest("base64url")}:0`]);
    expect((await tryCode(ip, email, code)).statusCode).toBe(400);
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).not.toBe(code);
    expect((await row(email))!.value).toMatch(/^v1\./);
    expect((await tryCode(`${nextNet()}::1`, email, lastCode(email))).statusCode).toBe(200);
  });

  it("makes a new code when the live one was encrypted under a secret since rotated", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    await setRow(email, "value = $2", [`${await codeCipher("r".repeat(40)).encrypt(code)}:0`]);
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).not.toBe(code);
  });

  it("answers an address padded with spaces as Better Auth does, invalid, mailing and counting nothing", async () => {
    const email = await person();
    const before = await counted("request");
    const padded = await ask(`${nextNet()}::1`, `  ${email} `);
    expect(padded.statusCode).toBe(400);
    expect(padded.json()).toMatchObject({ code: "INVALID_EMAIL" });
    expect(mails(email)).toEqual([]);
    await vi.waitFor(async () => expect(await counted("request")).toBe(before));
  });

  it("refuses a client address with a zone id, and names none for anything else that isn't one", async () => {
    const res = await ask("fe80::1%eth0", "zone@example.test");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "the client address header is malformed" });
    for (const bad of ["", "fe80::1%eth0", "1.2.3", "2001:db8::1::2", "example.test", "::ffff:999.1.1.1"]) expect(() => clientKey(bad)).toThrow(RangeError);
  });
});

describe("edge cases", () => {
  it("frees a client's new addresses an hour after they were mailed", async () => {
    const net = nextNet();
    const cookie = await inviteFrom(`${net}::1`);
    const start = (await pool.query<{ t: Date }>("SELECT clock_timestamp() AS t")).rows[0]!.t;
    for (const [i, email] of strangers(INVITEES_PER_CLIENT).entries()) await askInvited(`${net}:${i + 1}::1`, cookie, email);
    const late = strangers(2);
    await askInvited(`${net}:fe::1`, cookie, late[0]!);
    expect(mails(late[0]!)).toEqual([]);
    await pool.query("UPDATE app.code_request SET requested_at = requested_at - interval '61 minutes' WHERE kind = 'invitee' AND requested_at >= $1", [start]);
    await askInvited(`${net}:fd::1`, cookie, late[1]!);
    expect(mails(late[1]!)).toHaveLength(1);
    // The rows past the hour are gone, not only passed over.
    expect(Number((await pool.query("SELECT count(*) FROM app.code_request WHERE kind = 'invitee' AND requested_at <= now() - interval '1 hour'")).rows[0].count)).toBe(0);
  });

  it("gives back a request Better Auth's own limit refused, so pressing send again doesn't use up the hour", async () => {
    const email = await person();
    const ip = `${nextNet()}::1`;
    const before = await counted("request");
    // Better Auth takes 3 code requests a minute from one client: the 4th is its 429, with the seconds.
    for (let i = 0; i < 3; i++) expect((await ask(ip, email)).statusCode).toBe(200);
    const limited = await ask(ip, email);
    expect(limited.statusCode).toBe(429);
    expect(limited.json<{ error: string }>().error).toMatch(/^too many tries; try again in \d+ seconds?$/);
    await vi.waitFor(async () => expect(await counted("request")).toBe(before + 3));
  });

  it("ends a code at 10 minutes again after Better Auth answers, if a row came back with a later end", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    // As Better Auth leaves it when a request is answered while a try holds the row, and puts the row back afterwards.
    await setRow(email, `"expiresAt" = "createdAt" + interval '20 minutes'`);
    expect((await tryCode(`${nextNet()}::1`, email, wrongFor(lastCode(email)))).statusCode).toBe(400);
    await vi.waitFor(async () => {
      const stored = (await row(email))!;
      expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(10 * 60_000);
    });
  });

  it(`mails at most ${MAILS_PER_ADDRESS_IN_ALL} codes an hour to an address, new ones included`, async () => {
    const email = await person();
    for (let i = 0; i < MAILS_PER_ADDRESS_IN_ALL + 1; i++) {
      await pool.query("DELETE FROM auth.verification WHERE identifier = $1", [identifier(email)]);
      expect((await ask(`${nextNet()}::1`, email)).statusCode).toBe(200);
    }
    expect(mails(email)).toHaveLength(MAILS_PER_ADDRESS_IN_ALL);
  });

  it("makes a new code once the live one is 10 minutes old, however often it was sent again", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    // Sent again at 8 minutes: Better Auth would make it end at 13; it ends at 10.
    await setRow(email, `"createdAt" = now() - interval '8 minutes'`);
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).toBe(code);
    await setRow(email, `"createdAt" = "createdAt" - interval '2 minutes 1 second', "expiresAt" = "expiresAt" - interval '2 minutes 1 second'`);
    expect((await tryCode(`${nextNet()}::1`, email, code)).statusCode).toBe(400);
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).not.toBe(code);
  });

  it("ends, unmailed, a live code found past its 10 minutes, so the next request makes a new one", async () => {
    const email = await person();
    // The server looks at a code's end once more after it has answered (`clampCode`). A late look would end the row that
    // is made older here, before the request that should find it.
    const queries = vi.spyOn(pool, "query");
    onTestFinished(() => queries.mockRestore());
    const looks = () => queries.mock.calls.flatMap(([text], i) => (typeof text === "string" && text.startsWith('UPDATE auth.verification SET "expiresAt" = "createdAt"') ? [queries.mock.results[i]!.value as unknown] : []));
    await ask(`${nextNet()}::1`, email);
    await vi.waitFor(() => expect(looks()).toHaveLength(1));
    await Promise.all(looks());
    const code = lastCode(email);
    await setRow(email, `"createdAt" = now() - interval '10 minutes 1 second', "expiresAt" = now() + interval '1 minute'`);
    await ask(`${nextNet()}::1`, email);
    expect(mails(email)).toHaveLength(1);
    expect(await row(email)).toBeUndefined();
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).not.toBe(code);
  });

  it("ends a code sent again 10 minutes after it was made, and its mail says the minutes left", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    await setRow(email, `"createdAt" = now() - interval '6 minutes 30 seconds'`);
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).toBe(code);
    expect(mails(email).at(-1)!.text).toContain("It works once, for 3 minutes.");
    const stored = (await row(email))!;
    expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(10 * 60_000);
  });

  it(`mails a code sent again at most ${MAILS_PER_ADDRESS} times an hour, but always mails a new one`, async () => {
    const email = await person();
    for (let i = 0; i < MAILS_PER_ADDRESS + 2; i++) expect((await ask(`${nextNet()}::1`, email)).statusCode).toBe(200);
    expect(mails(email)).toHaveLength(MAILS_PER_ADDRESS);
    await pool.query("DELETE FROM auth.verification WHERE identifier = $1", [identifier(email)]);
    await ask(`${nextNet()}::1`, email);
    expect(mails(email)).toHaveLength(MAILS_PER_ADDRESS + 1);
  });

  it(`lets exactly ${GUESSES_PER_CLIENT} of 7 wrong codes sent at once from one client reach the check`, async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const net = nextNet();
    const answers = await Promise.all(Array.from({ length: 7 }, (_, i) => tryCode(`${net}:${i + 1}::1`, email, wrongFor(lastCode(email)))));
    expect(answers.map((a) => a.statusCode).sort()).toEqual([...Array<number>(GUESSES_PER_CLIENT).fill(400), 429]);
    expect(answers.find((a) => a.statusCode === 429)!.json<{ error: string }>().error).toMatch(OURS);
  });

  it("counts neither the right code, an expired one, nor one refused by Better Auth's own limit as wrong", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    const before = await guesses();
    const ip = `${nextNet()}::1`;
    // Better Auth's own limit takes 3 code sign-ins a minute from one client: the 4th is its 429.
    for (let i = 0; i < 3; i++) expect((await tryCode(ip, email, wrongFor(code))).statusCode).toBe(400);
    const limited = await tryCode(ip, email, wrongFor(code));
    expect(limited.statusCode).toBe(429);
    expect(limited.json<{ error: string }>().error).toMatch(/^too many tries; try again in \d+ seconds?$/);
    // A try is given back just after the answer goes out.
    await vi.waitFor(async () => expect(await guesses()).toBe(before + 3));
    expect((await tryCode(`${nextNet()}::1`, email, code)).statusCode).toBe(200);
    await ask(`${nextNet()}::1`, email);
    await setRow(email, `"expiresAt" = now() - interval '1 second'`);
    expect((await tryCode(`${nextNet()}::1`, email, lastCode(email))).statusCode).toBe(400);
    await vi.waitFor(async () => expect(await guesses()).toBe(before + 3));
  });

  it("sends a code again after 29 wrong tries of it, and makes a new one after 30", async () => {
    const email = await person();
    await ask(`${nextNet()}::1`, email);
    const code = lastCode(email);
    const value = (await row(email))!.value.replace(/:0$/, "");
    await setRow(email, "value = $2", [`${value}:29`]);
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).toBe(code);
    await setRow(email, "value = $2", [`${value}:30`]);
    await ask(`${nextNet()}::1`, email);
    expect(lastCode(email)).not.toBe(code);
  });

  it("counts an address in any case as one, and frees a client's requests after an hour", async () => {
    const email = await person();
    const net = nextNet();
    for (let i = 1; i <= REQUESTS_PER_CLIENT; i++) await ask(`${net}:${i}::1`, i % 2 === 0 ? email.toUpperCase() : email);
    expect((await ask(`${net}:ff::1`, email.toUpperCase())).statusCode).toBe(429);
    await pool.query("UPDATE app.code_request SET requested_at = requested_at - interval '61 minutes' WHERE kind = 'request'");
    expect((await ask(`${net}:fe::1`, email)).statusCode).toBe(200);
  });
});

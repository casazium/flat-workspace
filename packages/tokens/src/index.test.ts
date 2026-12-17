import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { agentNote, AUDIENCE, bearer, checkSecret, runMode, DEV_POWERSYNC_SECRET, DEV_SECRET, issueToken, keyFor, LINK_AUDIENCE, MAX_LIFETIME_S, MAX_NAME_UNITS, POWERSYNC_AUDIENCE, TokenError, verifyToken } from "./index.ts";

const NOW = Date.UTC(2026, 10, 25, 12);
const secret = DEV_SECRET;
const alice = { sub: "u_alice", name: "Alice" };
const issue = (identity = alice, extra: { lifetimeS?: number; now?: number; audience?: string; secret?: string } = {}) => issueToken(identity, { secret, now: NOW, ...extra });
const verify = (token: string, extra: { now?: number; audience?: string; secret?: string } = {}) => verifyToken(token, { secret, now: NOW, ...extra });
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
/** A token with any payload, correctly signed with `key` (the page-body key by default), to test the checks behind the signature. */
const forge = (payload: object, header: object = { alg: "HS256", typ: "JWT" }, key: Buffer | string = keyFor(secret, AUDIENCE)) => {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.${createHmac("sha256", key).update(`${h}.${p}`).digest("base64url")}`;
};
const valid = { ...alice, aud: AUDIENCE, iat: NOW / 1000, exp: NOW / 1000 + 900 };

describe("positive", () => {
  it("carries a page the token is limited to, and none unless asked", () => {
    const limited = issueToken(alice, { secret, now: NOW, page: "p_1" });
    expect(verify(limited)).toEqual({ ...valid, page: "p_1" });
    expect(verify(issue())).not.toHaveProperty("page");
  });

  it("carries why the page is kept first, and nothing unless asked", () => {
    for (const keep of ["restore", "import"] as const) expect(verify(issueToken(alice, { secret, now: NOW, page: "p_1", keep })).keep).toBe(keep);
    expect(verify(issueToken(alice, { secret, now: NOW, page: "p_1" }))).not.toHaveProperty("keep");
  });

  it("carries an agent's note with keep agent, for chat and for a named token", () => {
    const chat = verify(issueToken(alice, { secret, now: NOW, page: "p_1", keep: "agent", agent: { via: "chat", key: "c_1" } }));
    expect(chat).toEqual({ ...valid, page: "p_1", keep: "agent", agent: { via: "chat", key: "c_1" } });
    const mcp = verify(issueToken(alice, { secret, now: NOW, page: "p_1", keep: "agent", agent: { via: "mcp", key: "t_1", name: "Laptop" } }));
    expect(mcp.agent).toEqual({ via: "mcp", key: "t_1", name: "Laptop" });
  });

  it("round-trips the user, name, audience and times, and names no workspace", () => {
    expect(verify(issue())).toEqual(valid);
    expect(decode(issue().split(".")[1]!)).not.toHaveProperty("ws");
  });

  it("puts the algorithm and key id in the header", () => {
    expect(decode(issue().split(".")[0]!)).toEqual({ alg: "HS256", typ: "JWT", kid: "m1" });
  });

  it("accepts a real secret in production, and the development secret outside it", () => {
    expect(checkSecret("x".repeat(48), true)).toBe("x".repeat(48));
    expect(checkSecret(DEV_SECRET, false)).toBe(DEV_SECRET);
  });

  it("carries the session a person's token came from, and none unless asked (M7 PR 6b)", () => {
    const token = issueToken(alice, { secret, now: NOW, sid: "s_abc123" });
    expect(verify(token).sid).toBe("s_abc123");
    expect(decode(token.split(".")[1]!)["sid"]).toBe("s_abc123");
    expect(verify(issue())).not.toHaveProperty("sid");
    expect(verify(issueToken(alice, { secret, now: NOW, page: "p_1", sid: "s_1" })).page).toBe("p_1");
  });

  it("reads the mode a service was started in (M7 PR 6)", () => {
    expect(runMode({ NODE_ENV: "production" })).toBe("production");
    expect(runMode({ NODE_ENV: "development", TOKEN_SECRET: undefined })).toBe("development");
    expect(runMode({ NODE_ENV: "test" })).toBe("test");
  });

  it("reads a bearer header", () => {
    expect(bearer("Bearer abc.def.ghi")).toBe("abc.def.ghi");
  });
});

describe("negative", () => {
  it("won't issue or accept a reason to keep the page that it doesn't know, or one for no page", () => {
    expect(() => issueToken(alice, { secret, now: NOW, page: "p_1", keep: "edits" as "import" })).toThrow("keep must be restore, import or agent, for one page");
    expect(() => issueToken(alice, { secret, now: NOW, keep: "import" })).toThrow(RangeError);
    expect(() => verify(forge({ ...valid, page: "p_1", keep: "edits" }))).toThrow("malformed keep");
    expect(() => verify(forge({ ...valid, keep: "import" }))).toThrow("malformed keep");
  });

  it("won't issue or accept an agent note without keep agent, keep agent without one, or a malformed one", () => {
    const base = { secret, now: NOW, page: "p_1" };
    expect(() => issueToken(alice, { ...base, keep: "agent" })).toThrow("agent goes with keep agent, and only with it");
    expect(() => issueToken(alice, { ...base, keep: "import", agent: { via: "chat", key: "c_1" } })).toThrow("agent goes with keep agent");
    expect(() => issueToken(alice, { ...base, agent: { via: "chat", key: "c_1" } })).toThrow(RangeError);
    expect(() => issueToken(alice, { ...base, keep: "agent", agent: { via: "email" as "chat", key: "c_1" } })).toThrow("agent must say chat or mcp");
    expect(() => issueToken(alice, { ...base, keep: "agent", agent: { via: "chat", key: "two words" } })).toThrow("agent must say chat or mcp");
    expect(() => issueToken(alice, { ...base, keep: "agent", agent: { via: "chat", key: "c_1", name: "Laptop" } })).toThrow("a name only for mcp");
    expect(() => issueToken(alice, { ...base, keep: "agent", agent: { via: "mcp", key: "t_1", name: "line\nbreak" } })).toThrow(RangeError);
    const signed = { ...valid, page: "p_1" };
    expect(() => verify(forge({ ...signed, keep: "agent" }))).toThrow("malformed agent");
    expect(() => verify(forge({ ...signed, keep: "restore", agent: { via: "chat", key: "c_1" } }))).toThrow("malformed agent");
    expect(() => verify(forge({ ...signed, agent: { via: "chat", key: "c_1" } }))).toThrow("malformed agent");
    for (const agent of [null, "chat", [], { via: "chat" }, { via: "chat", key: "" }, { via: "mcp", key: "t", name: 7 }]) {
      expect(() => verify(forge({ ...signed, keep: "agent", agent })), JSON.stringify(agent)).toThrow("malformed agent");
    }
  });

  it("won't issue or accept a page that isn't an id", () => {
    expect(() => issueToken(alice, { secret, now: NOW, page: "two words" })).toThrow("page must be 1 to 200 characters with no whitespace");
    expect(() => issueToken(alice, { secret, now: NOW, page: "" })).toThrow(RangeError);
    expect(() => verify(forge({ ...valid, page: 7 }))).toThrow("malformed page");
    expect(() => verify(forge({ ...valid, page: "" }))).toThrow("malformed page");
  });

  it("rejects another secret, a tampered payload, another audience and an expired token", () => {
    expect(() => verify(issue(alice, { secret: "y".repeat(40) }))).toThrow("bad signature");
    const [h, , s] = issue().split(".");
    expect(() => verify(`${h}.${Buffer.from(JSON.stringify({ ...valid, sub: "u_mallory" })).toString("base64url")}.${s}`)).toThrow("bad signature");
    expect(() => verify(issue(alice, { audience: LINK_AUDIENCE }))).toThrow("wrong audience");
    // A token for PowerSync's rows can't open page bodies, and one for page bodies can't sync rows.
    expect(POWERSYNC_AUDIENCE).not.toBe(AUDIENCE);
    expect(() => verify(issue(alice, { audience: POWERSYNC_AUDIENCE }))).toThrow("wrong audience");
    expect(() => verify(issue(), { audience: POWERSYNC_AUDIENCE })).toThrow("wrong audience");
    expect(verify(issue(alice, { audience: POWERSYNC_AUDIENCE }), { audience: POWERSYNC_AUDIENCE }).aud).toBe(POWERSYNC_AUDIENCE);
    expect(() => verify(issue(alice, { lifetimeS: 60 }), { now: NOW + 61_000 })).toThrow("expired");
  });

  it("rejects alg none and other algorithms even with a matching signature", () => {
    expect(() => verify(forge(valid, { alg: "none" }))).toThrow("unsupported algorithm");
    expect(() => verify(forge(valid, { alg: "HS512" }))).toThrow("unsupported algorithm");
  });

  it("rejects signed tokens whose claims are missing or malformed", () => {
    expect(() => verify(forge({ ...valid, sub: "" }))).toThrow("missing subject");
    expect(() => verify(forge({ ...valid, name: " " }))).toThrow("missing name");
    expect(() => verify(forge({ ...valid, exp: "later" }))).toThrow("missing iat or exp");
    expect(() => verify(forge({ ...valid, iat: NOW / 1000 + 120 }))).toThrow("issued in the future");
    expect(() => verify(forge([1, 2]))).toThrow(TokenError);
  });

  it("rejects malformed tokens as TokenError", () => {
    for (const token of ["", "a.b", "a.b.c.d", "x.y.z"]) expect(() => verify(token), token).toThrow(TokenError);
    expect(() => verify(42 as unknown as string)).toThrow("malformed token");
  });

  it("refuses to issue for bad identities and lifetimes", () => {
    expect(() => issue({ ...alice, sub: "a b" })).toThrow(RangeError);
    expect(() => issue({ ...alice, sub: "" })).toThrow(RangeError);
    expect(() => issue({ ...alice, name: "" })).toThrow(RangeError);
    expect(() => issue({ ...alice, name: "line\nbreak" })).toThrow(RangeError);
    expect(() => issue(alice, { lifetimeS: 0 })).toThrow(RangeError);
    expect(() => issue(alice, { lifetimeS: 1.5 })).toThrow(RangeError);
  });

  it("refuses a missing or short secret anywhere, and the development secret in production", () => {
    expect(() => checkSecret(undefined, false)).toThrow("required");
    expect(() => checkSecret("", true)).toThrow("required");
    expect(() => checkSecret("short", false)).toThrow("at least 32");
    expect(() => checkSecret(DEV_SECRET, true)).toThrow("production");
  });

  it("won't issue or accept a malformed sid, or one with a kept page or an agent's note (M7 PR 6b)", () => {
    for (const sid of ["", "has space", "x".repeat(201)]) expect(() => issueToken(alice, { secret, now: NOW, sid })).toThrow(RangeError);
    expect(() => issueToken(alice, { secret, now: NOW, page: "p_1", keep: "restore", sid: "s_1" })).toThrow(RangeError);
    expect(() => issueToken(alice, { secret, now: NOW, page: "p_1", keep: "agent", agent: { via: "chat", key: "k_1" }, sid: "s_1" })).toThrow(RangeError);
    for (const sid of ["", 7, null, ["s_1"], "a b"]) expect(() => verify(forge({ ...valid, sid }))).toThrow("malformed sid");
    expect(() => verify(forge({ ...valid, page: "p_1", keep: "restore", sid: "s_1" }))).toThrow("sid with a kept page");
  });

  it("refuses to name a mode when NODE_ENV is unset, empty or anything else", () => {
    expect(() => runMode({})).toThrow("not unset");
    expect(() => runMode({ NODE_ENV: undefined })).toThrow("not unset");
    expect(() => runMode({ NODE_ENV: "" })).toThrow('not ""');
    expect(() => runMode({ NODE_ENV: "staging" })).toThrow(RangeError);
  });

  it("refuses a bearer header in any other shape", () => {
    for (const header of [undefined, "", "Bearer", "Bearer a b", "bearer abc", "Basic abc"]) expect(() => bearer(header), String(header)).toThrow(TokenError);
  });
});

describe("negative, keys per audience (M7 PR 6f)", () => {
  it("signs each audience with its own key: a token signed with another's, or with the secret as is, fails", () => {
    for (const audience of [AUDIENCE, LINK_AUDIENCE]) {
      const claims = { ...valid, aud: audience };
      expect(verify(forge(claims, undefined, keyFor(secret, audience)), { audience }).aud).toBe(audience);
      expect(() => verify(forge(claims, undefined, secret), { audience })).toThrow("bad signature");
      const other = audience === AUDIENCE ? LINK_AUDIENCE : AUDIENCE;
      expect(() => verify(forge(claims, undefined, keyFor(secret, other)), { audience })).toThrow("bad signature");
    }
  });

  it("signs PowerSync's tokens with its secret as is, which PowerSync reads directly, and no other key verifies them", () => {
    const claims = { ...valid, aud: POWERSYNC_AUDIENCE };
    const token = issueToken(alice, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE, now: NOW });
    expect(token.split(".")[2]).toBe(forge(claims, { alg: "HS256", typ: "JWT", kid: "m1" }, DEV_POWERSYNC_SECRET).split(".")[2]);
    expect(verify(token, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }).aud).toBe(POWERSYNC_AUDIENCE);
    expect(() => verify(token, { secret: DEV_SECRET, audience: POWERSYNC_AUDIENCE })).toThrow("bad signature");
  });

  it("has no key for any other audience, issuing or verifying", () => {
    expect(() => keyFor(secret, "other")).toThrow(RangeError);
    expect(() => issue(alice, { audience: "other" })).toThrow("no key for the audience");
    expect(() => verify(forge({ ...valid, aud: "other" }), { audience: "other" })).toThrow("no key for the audience");
  });

  it("refuses either development secret in production", () => {
    expect(() => checkSecret(DEV_POWERSYNC_SECRET, true)).toThrow("development");
    expect(checkSecret(DEV_POWERSYNC_SECRET, false)).toBe(DEV_POWERSYNC_SECRET);
    expect(DEV_POWERSYNC_SECRET).not.toBe(DEV_SECRET);
  });
});

describe("edge cases", () => {
  it("derives the same key for a secret and audience every time, different for each audience and each secret (M7 PR 6f)", () => {
    expect(keyFor(secret, AUDIENCE).equals(keyFor(secret, AUDIENCE))).toBe(true);
    expect(keyFor(secret, AUDIENCE)).toHaveLength(32);
    expect(keyFor(secret, AUDIENCE).equals(keyFor(secret, LINK_AUDIENCE))).toBe(false);
    expect(keyFor(secret, AUDIENCE).equals(keyFor("y".repeat(40), AUDIENCE))).toBe(false);
    expect(keyFor(secret, AUDIENCE).equals(Buffer.from(secret))).toBe(false);
    // Past the cache's 16 entries, keys are still right.
    const first = keyFor(secret, AUDIENCE);
    for (let i = 0; i < 20; i++) keyFor(`${"z".repeat(40)}${i}`, LINK_AUDIENCE);
    expect(keyFor(secret, AUDIENCE).equals(first)).toBe(true);
  });

  it("names the wrong audience before checking a signature it couldn't verify, as apps/sync's link fallback needs (M7 PR 6f)", () => {
    const link = issue(alice, { audience: LINK_AUDIENCE });
    expect(() => verify(link)).toThrow("wrong audience");
    expect(verify(link, { audience: LINK_AUDIENCE }).aud).toBe(LINK_AUDIENCE);
  });

  it("takes a page id of exactly 200 characters, and not 201", () => {
    expect(verify(issueToken(alice, { secret, now: NOW, page: "p".repeat(200) })).page).toHaveLength(200);
    expect(() => issueToken(alice, { secret, now: NOW, page: "p".repeat(201) })).toThrow(RangeError);
  });

  it("accepts lifetimes of 1 second and of the 60-minute maximum, and refuses just over", () => {
    expect(verify(issue(alice, { lifetimeS: 1 })).exp).toBe(NOW / 1000 + 1);
    expect(verify(issue(alice, { lifetimeS: MAX_LIFETIME_S })).exp).toBe(NOW / 1000 + MAX_LIFETIME_S);
    expect(() => issue(alice, { lifetimeS: MAX_LIFETIME_S + 1 })).toThrow(RangeError);
  });

  it("accepts a signed lifetime of exactly the maximum, and refuses one second more or none at all (M7 PR 6)", () => {
    expect(verify(forge({ ...valid, exp: valid.iat + MAX_LIFETIME_S })).exp).toBe(valid.iat + MAX_LIFETIME_S);
    expect(() => verify(forge({ ...valid, exp: valid.iat + MAX_LIFETIME_S + 1 }))).toThrow("lifetime out of range");
    expect(() => verify(forge({ ...valid, iat: valid.iat - 60, exp: valid.iat - 60 }), { now: NOW - 120_000 })).toThrow("lifetime out of range");
    expect(() => verify(forge({ ...valid, exp: valid.iat + 10 * 365 * 86_400 }))).toThrow(TokenError);
  });

  it("expires exactly at exp, and allows a minute of clock skew on iat", () => {
    const token = issue(alice, { lifetimeS: 60 });
    expect(() => verify(token, { now: NOW + 59_999 })).not.toThrow();
    expect(() => verify(token, { now: NOW + 60_000 })).toThrow("expired");
    expect(() => verify(token, { now: NOW - 60_000 })).not.toThrow();
    expect(() => verify(token, { now: NOW - 61_000 })).toThrow("issued in the future");
  });

  it("carries a Unicode name of the maximum length, and refuses one unit more or a lone surrogate", () => {
    const name = "É".repeat(MAX_NAME_UNITS);
    expect(verify(issue({ ...alice, name })).name).toBe(name);
    expect(() => issue({ ...alice, name: `${name}x` })).toThrow(RangeError);
    expect(() => issue({ ...alice, name: "\ud800" })).toThrow(RangeError);
    expect(verify(issue({ ...alice, name: "Zoë 👩‍💻" })).name).toBe("Zoë 👩‍💻");
  });

  it("takes a sid of exactly 200 characters, and not 201", () => {
    expect(verify(issueToken(alice, { secret, now: NOW, sid: "s".repeat(200) })).sid).toHaveLength(200);
    expect(() => verify(forge({ ...valid, sid: "s".repeat(201) }))).toThrow("malformed sid");
  });

  it("takes no near miss of a mode: case, spaces or a prefix", () => {
    for (const mode of ["Production", "PRODUCTION", " production", "production ", "prod", "dev", "development\n"]) expect(() => runMode({ NODE_ENV: mode })).toThrow(RangeError);
  });

  it("returns only the known claims, dropping anything extra a signer added", () => {
    expect(verify(forge({ ...valid, admin: true }))).toEqual(valid);
    const agent = { via: "mcp", key: "t_1", name: "Laptop", admin: true };
    expect(verify(forge({ ...valid, page: "p_1", keep: "agent", agent })).agent).toEqual({ via: "mcp", key: "t_1", name: "Laptop" });
  });

  it("takes an agent key of 200 characters and a token name of the maximum length, and not more", () => {
    const name = "É".repeat(MAX_NAME_UNITS);
    expect(agentNote({ via: "mcp", key: "k".repeat(200), name })).toEqual({ via: "mcp", key: "k".repeat(200), name });
    expect(agentNote({ via: "mcp", key: "k".repeat(201) })).toBeNull();
    expect(agentNote({ via: "mcp", key: "k", name: `${name}x` })).toBeNull();
    expect(agentNote({ via: "mcp", key: "k", name: " " })).toBeNull();
    expect(agentNote({ via: "mcp", key: "k" })).toEqual({ via: "mcp", key: "k" });
  });

  it("accepts a token from before M2 PR 6a, and drops the workspace it names", () => {
    // M1's tokens carried a workspace; one still live after a deploy verifies, and the claim can't reach a caller.
    expect(verify(forge({ ...valid, ws: "w_studio" }))).toEqual(valid);
    expect(verify(forge({ ...valid, ws: "two words" }))).toEqual(valid);
  });

  it("accepts a secret of exactly the minimum length", () => {
    expect(checkSecret("s".repeat(32), true)).toHaveLength(32);
    expect(() => checkSecret("s".repeat(31), false)).toThrow(RangeError);
  });
});

import { describe, expect, it } from "vitest";
import { bearer, issueToken, MAX_LIFETIME_S, SPIKE_AUDIENCE, TokenError, verifyToken } from "./jwt.ts";

const NOW = Date.UTC(2026, 10, 22, 12);
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

describe("issueToken and verifyToken", () => {
  describe("positive", () => {
    it("round-trips the subject, audience and times", () => {
      const claims = verifyToken(issueToken("alice", { now: NOW }), { now: NOW });
      expect(claims).toEqual({ sub: "alice", aud: SPIKE_AUDIENCE, iat: NOW / 1000, exp: NOW / 1000 + 900 });
    });

    it("puts the kid and algorithm PowerSync expects in the header", () => {
      expect(decode(issueToken("alice").split(".")[0]!)).toEqual({ alg: "HS256", typ: "JWT", kid: "spike" });
    });

    it("matches the key configured in powersync/service.yaml (base64url of the secret)", () => {
      expect(Buffer.from("spike-local-only-hs256-secret-do-not-reuse-0001").toString("base64url")).toBe(
        "c3Bpa2UtbG9jYWwtb25seS1oczI1Ni1zZWNyZXQtZG8tbm90LXJldXNlLTAwMDE",
      );
    });
  });

  describe("negative", () => {
    it("rejects a token signed with another secret", () => {
      expect(() => verifyToken(issueToken("alice", { secret: "other" }))).toThrow("bad signature");
    });

    it("rejects a tampered payload", () => {
      const [h, , s] = issueToken("alice").split(".");
      const forged = Buffer.from(JSON.stringify({ sub: "carol", aud: SPIKE_AUDIENCE, iat: 1, exp: 9e9 })).toString("base64url");
      expect(() => verifyToken(`${h}.${forged}.${s}`)).toThrow("bad signature");
    });

    it("rejects an expired token, a wrong audience and a malformed one", () => {
      expect(() => verifyToken(issueToken("alice", { now: NOW, lifetimeS: 60 }), { now: NOW + 61_000 })).toThrow("expired");
      expect(() => verifyToken(issueToken("alice", { audience: "other" }))).toThrow("wrong audience");
      expect(() => verifyToken("a.b")).toThrow("malformed token");
    });

    it("rejects alg none, even with a matching signature", () => {
      const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
      const payload = issueToken("alice").split(".")[1]!;
      const { createHmac } = require("node:crypto") as typeof import("node:crypto");
      const sig = createHmac("sha256", "spike-local-only-hs256-secret-do-not-reuse-0001").update(`${header}.${payload}`).digest("base64url");
      expect(() => verifyToken(`${header}.${payload}.${sig}`)).toThrow("unsupported algorithm");
    });

    it.each([[""], ["al ice"], [" "]])("refuses to issue for the user id %j", (user) => {
      expect(() => issueToken(user)).toThrow(RangeError);
    });

    it("throws TokenError, so callers can map it to 401", () => {
      expect(() => verifyToken("x.y.z")).toThrow(TokenError);
    });
  });

  describe("edge cases", () => {
    it("accepts lifetimes of 1 second and of PowerSync's 60-minute maximum, and refuses just over", () => {
      expect(() => issueToken("a", { lifetimeS: 1 })).not.toThrow();
      expect(() => issueToken("a", { lifetimeS: MAX_LIFETIME_S })).not.toThrow();
      expect(() => issueToken("a", { lifetimeS: MAX_LIFETIME_S + 1 })).toThrow(RangeError);
      expect(() => issueToken("a", { lifetimeS: 0 })).toThrow(RangeError);
    });

    it("treats the exact expiry second as expired", () => {
      const t = issueToken("a", { now: NOW, lifetimeS: 10 });
      expect(() => verifyToken(t, { now: NOW + 9_999 })).not.toThrow();
      expect(() => verifyToken(t, { now: NOW + 10_000 })).toThrow("expired");
    });

    it("tolerates a minute of clock skew for iat, not more", () => {
      expect(() => verifyToken(issueToken("a", { now: NOW + 60_000 }), { now: NOW })).not.toThrow();
      expect(() => verifyToken(issueToken("a", { now: NOW + 61_000 }), { now: NOW })).toThrow("issued in the future");
    });

    it("keeps Unicode user ids exactly", () => {
      expect(verifyToken(issueToken("zoë-👩‍💻")).sub).toBe("zoë-👩‍💻");
    });

    it("rejects a payload that isn't JSON but is correctly signed", () => {
      const { createHmac } = require("node:crypto") as typeof import("node:crypto");
      const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
      const payload = Buffer.from("not json").toString("base64url");
      const sig = createHmac("sha256", "spike-local-only-hs256-secret-do-not-reuse-0001").update(`${header}.${payload}`).digest("base64url");
      expect(() => verifyToken(`${header}.${payload}.${sig}`)).toThrow("malformed token");
    });

    it("rejects a signed token missing sub or times", () => {
      const { createHmac } = require("node:crypto") as typeof import("node:crypto");
      const make = (claims: object) => {
        const header = Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url");
        const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
        const sig = createHmac("sha256", "spike-local-only-hs256-secret-do-not-reuse-0001").update(`${header}.${payload}`).digest("base64url");
        return `${header}.${payload}.${sig}`;
      };
      expect(() => verifyToken(make({ aud: SPIKE_AUDIENCE, iat: 1, exp: 9e9 }))).toThrow("missing subject");
      expect(() => verifyToken(make({ sub: "a", aud: SPIKE_AUDIENCE }))).toThrow("missing iat or exp");
    });
  });
});

describe("bearer", () => {
  describe("positive", () => {
    it("extracts the token", () => {
      expect(bearer("Bearer abc.def.ghi")).toBe("abc.def.ghi");
    });
  });

  describe("negative", () => {
    it.each([[undefined], [""], ["abc"], ["Basic abc"], ["Bearer "]])("rejects %j", (header) => {
      expect(() => bearer(header)).toThrow("missing bearer token");
    });
  });

  describe("edge cases", () => {
    it("rejects extra spaces and lowercase bearer, rather than guessing", () => {
      expect(() => bearer("Bearer  abc")).toThrow();
      expect(() => bearer("bearer abc")).toThrow();
      expect(() => bearer("Bearer abc def")).toThrow();
    });
  });
});

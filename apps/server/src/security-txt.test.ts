import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { readSecurityContact, registerSecurityTxt, SECURITY_TXT_DAYS, SECURITY_TXT_PATH, securityTxt } from "./security-txt.ts";

/** security.txt (RFC 9116; decision 0101): built from SECURITY_CONTACT, with Expires always ahead and under a year. */
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 18, 16, 30, 5, 123);
const ORIGIN = "https://app.example.test";

function served(contact: string | null, now = () => NOW) {
  const app = Fastify();
  registerSecurityTxt(app, { contact, publicUrl: ORIGIN, now });
  return app;
}

/** RFC 9116's fields, read back from the text: each line "Name: value". */
function fields(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const m = /^([A-Za-z-]+): (.+)$/.exec(line);
    if (m === null) throw new Error(`not a field: ${JSON.stringify(line)}`);
    out.set(m[1]!, [...(out.get(m[1]!) ?? []), m[2]!]);
  }
  return out;
}

const db = await testDatabase();
afterAll(async () => {
  await db.drop();
});

describe("positive", () => {
  it("serves the contact, a canonical address and an Expires half a year ahead, as plain text", async () => {
    const app = served("mailto:security@example.test");
    const res = await app.inject({ method: "GET", url: SECURITY_TXT_PATH });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("max-age=86400");
    const f = fields(res.body);
    expect(f.get("Contact")).toEqual(["mailto:security@example.test"]);
    expect(f.get("Expires")).toEqual(["2027-06-16T00:00:00Z"]);
    expect(f.get("Preferred-Languages")).toEqual(["en"]);
    expect(f.get("Canonical")).toEqual([`${ORIGIN}/.well-known/security.txt`]);
    expect(res.body.endsWith("\n")).toBe(true);
  });

  it("reads SECURITY_CONTACT as an email address or an https URL", () => {
    expect(readSecurityContact("security@example.test")).toBe("mailto:security@example.test");
    expect(readSecurityContact("mailto:security@example.test")).toBe("mailto:security@example.test");
    expect(readSecurityContact("MAILTO:security@example.test")).toBe("mailto:security@example.test");
    expect(readSecurityContact("https://example.test/security")).toBe("https://example.test/security");
    expect(readConfig({ SECURITY_CONTACT: "security@example.test" }).securityContact).toBe("mailto:security@example.test");
  });

  it("is served by the app as built, from its option", async () => {
    const app = buildApp({ pool: db.pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, securityContact: "mailto:security@example.test" });
    try {
      const res = await app.inject({ method: "GET", url: SECURITY_TXT_PATH });
      expect(res.statusCode).toBe(200);
      expect(fields(res.body).get("Contact")).toEqual(["mailto:security@example.test"]);
    } finally {
      await app.close();
    }
  });
});

describe("negative", () => {
  it("serves none without a contact: a 404, not the app's page", async () => {
    const res = await served(null).inject({ method: "GET", url: SECURITY_TXT_PATH });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("Contact");
    expect(readConfig({}).securityContact).toBeNull();
    const app = buildApp({ pool: db.pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN });
    try {
      expect((await app.inject({ method: "GET", url: SECURITY_TXT_PATH })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("refuses a contact that is neither an email address nor an https URL, so the server doesn't start", () => {
    for (const bad of ["security", "http://example.test/security", "ftp://example.test", "mailto:", "mailto:security", "mailto:mailto:security@example.test", "javascript:alert(1)", "https://user:pw@example.test/", "https://user@example.test/", "security@example.test?subject=x.yz", "a#b@example.test", "a%b@example.test", "a/b@example.test", "a..b@example.test", `${"a".repeat(65)}@example.test`, "security@[example.test", "a b@example.test", "<security@example.test>", "security@example"]) {
      expect(() => readSecurityContact(bad), bad).toThrow(/SECURITY_CONTACT must be an email address or an https URL/);
    }
    expect(() => readConfig({ SECURITY_CONTACT: "nobody" })).toThrow(/SECURITY_CONTACT/);
  });

  it("answers only GET at its own path", async () => {
    const app = served("mailto:security@example.test");
    expect((await app.inject({ method: "POST", url: SECURITY_TXT_PATH })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/security.txt" })).statusCode).toBe(404);
  });
});

describe("edge cases", () => {
  it("treats an empty or blank setting as none, and trims one with spaces around it", () => {
    expect(readSecurityContact(undefined)).toBeNull();
    expect(readSecurityContact("")).toBeNull();
    expect(readSecurityContact("   ")).toBeNull();
    expect(readSecurityContact("  security@example.test \n")).toBe("mailto:security@example.test");
  });

  it("keeps Expires the same all day, moves it at midnight UTC, and keeps it ahead and under a year", () => {
    const at = (t: number) => fields(securityTxt("mailto:s@example.test", ORIGIN, t)).get("Expires")![0]!;
    const midnight = Date.UTC(2026, 11, 18);
    expect(at(midnight)).toBe(at(midnight + DAY - 1));
    expect(at(midnight + DAY)).not.toBe(at(midnight + DAY - 1));
    for (const t of [midnight, midnight + DAY - 1, Date.UTC(2028, 1, 29, 23, 59, 59)]) {
      const expires = Date.parse(at(t));
      expect(expires - t).toBeGreaterThan((SECURITY_TXT_DAYS - 1) * DAY);
      expect(expires - t).toBeLessThan(365 * DAY);
    }
  });

  it("serves each request as of its own moment, not the server's start", async () => {
    let now = NOW;
    const app = served("mailto:security@example.test", () => now);
    const first = fields((await app.inject({ method: "GET", url: SECURITY_TXT_PATH })).body).get("Expires");
    now += 30 * DAY;
    const later = fields((await app.inject({ method: "GET", url: SECURITY_TXT_PATH })).body).get("Expires");
    expect(Date.parse(later![0]!) - Date.parse(first![0]!)).toBe(30 * DAY);
  });

  it("keeps a long https contact whole, and a Unicode one as the URL standard writes it", () => {
    const long = `https://example.test/${"a".repeat(1500)}`;
    expect(readSecurityContact(long)).toBe(long);
    expect(readSecurityContact("https://exämple.test/sécurité")).toBe("https://xn--exmple-cua.test/s%C3%A9curit%C3%A9");
    expect(readSecurityContact("security@exämple.test")).toBe("mailto:security@xn--exmple-cua.test");
    expect(readSecurityContact(`${"a".repeat(64)}@example.test`)).toBe(`mailto:${"a".repeat(64)}@example.test`);
    expect(readSecurityContact("first.last+sec@example.test")).toBe("mailto:first.last+sec@example.test");
  });
});

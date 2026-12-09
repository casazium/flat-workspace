import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { LINK_TOKEN, linkTokenHash, linkUrl, newLinkToken, tokenOfPath } from "./token.ts";

/** A read-only link's token on the device (M2 PR 12c): 256 random bits, hashed as apps/server hashes it. */

describe("positive", () => {
  it("makes 43 base64url characters from 32 random bytes", () => {
    const token = newLinkToken();
    expect(token).toMatch(LINK_TOKEN);
    const fixed = newLinkToken((b) => b.fill(0xff));
    expect(fixed).toBe(Buffer.alloc(32, 0xff).toString("base64url"));
    expect(fixed).toMatch(LINK_TOKEN);
  });

  it("hashes as SHA-256 hex, and builds and reads the link's URL", async () => {
    const token = newLinkToken();
    expect(await linkTokenHash(token)).toBe(createHash("sha256").update(token).digest("hex"));
    expect(linkUrl("https://ws.example.test", token)).toBe(`https://ws.example.test/s/${token}`);
    expect(tokenOfPath(`/s/${token}`)).toBe(token);
  });
});

describe("negative", () => {
  it("reads no token from other paths or from tokens of the wrong shape", () => {
    const token = newLinkToken();
    for (const path of ["/", "/p/x", `/x/${token}`, "/s/", `/s/${token.slice(1)}`, `/s/${token}A`, `/s/${token.slice(0, 42)}+`, `/s/${token}/more`, `/S/${token}`]) {
      expect(tokenOfPath(path), path).toBeNull();
    }
  });
});

describe("edge cases", () => {
  it("never pads, whatever the bytes, and makes a different token each time", () => {
    for (const fill of [0, 1, 0x3e, 0x3f, 0xfb]) expect(newLinkToken((b) => b.fill(fill))).toMatch(LINK_TOKEN);
    expect(new Set(Array.from({ length: 50 }, () => newLinkToken())).size).toBe(50);
  });

  it("takes a trailing slash, and hashes the empty and Unicode strings", async () => {
    const token = newLinkToken();
    expect(tokenOfPath(`/s/${token}/`)).toBe(token);
    expect(await linkTokenHash("")).toBe(createHash("sha256").update("").digest("hex"));
    expect(await linkTokenHash("✨é")).toBe(createHash("sha256").update("✨é").digest("hex"));
  });
});

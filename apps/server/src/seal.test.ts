import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readKey, seal, unseal } from "./seal.ts";

/** Secrets sealed with a key the database doesn't hold (decisions 0069 and 0079). */
const key = randomBytes(32);

describe("positive", () => {
  it("opens what it sealed, with the same key and context", () => {
    const sealed = seal(key, "ai-key:w1", "sk-secret");
    expect(sealed.length).toBe(12 + 16 + "sk-secret".length);
    expect(sealed.toString("utf8")).not.toContain("sk-secret");
    expect(unseal(key, "ai-key:w1", sealed)).toBe("sk-secret");
  });

  it("reads a 32-byte key from base64", () => {
    expect(readKey("K", key.toString("base64"))).toEqual(key);
  });
});

describe("negative", () => {
  it("doesn't open with another key, in another context, or when changed", () => {
    const sealed = seal(key, "ai-key:w1", "sk-secret");
    expect(unseal(randomBytes(32), "ai-key:w1", sealed)).toBeNull();
    expect(unseal(key, "ai-key:w2", sealed)).toBeNull();
    // A Slack token's context is the workspace alone, so an AI key moved there doesn't open either.
    expect(unseal(key, "w1", sealed)).toBeNull();
    const changed = Buffer.from(sealed);
    changed[changed.length - 1]! ^= 1;
    expect(unseal(key, "ai-key:w1", changed)).toBeNull();
  });

  it("refuses a key of the wrong size or not in base64", () => {
    for (const bad of ["", "abc", randomBytes(31).toString("base64"), randomBytes(33).toString("base64"), `${key.toString("base64")}x`]) expect(() => readKey("AI_KEY_KEY", bad), bad).toThrow(/^AI_KEY_KEY must be 32 random bytes/);
  });
});

describe("edge cases", () => {
  it("seals the empty secret and long Unicode ones, differently each time", () => {
    expect(unseal(key, "c", seal(key, "c", ""))).toBe("");
    const long = "🔑".repeat(1_000);
    expect(unseal(key, "c", seal(key, "c", long))).toBe(long);
    expect(seal(key, "c", "same").equals(seal(key, "c", "same"))).toBe(false);
  });

  it("a truncated seal doesn't open", () => {
    expect(unseal(key, "c", Buffer.alloc(10))).toBeNull();
    expect(unseal(key, "c", Buffer.alloc(0))).toBeNull();
  });
});

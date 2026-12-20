import { describe, expect, it } from "vitest";
import { codeIdentifiers, storedIdentifier } from "./verification.ts";

// Known SHA-256 values, so a change of hash or encoding fails here and not only against Better Auth.
describe("positive", () => {
  it("hashes as Better Auth does: SHA-256 in base64url without padding", () => {
    expect(storedIdentifier("abc")).toBe("ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
  });

  it("covers every kind of code for an address", () => {
    expect(codeIdentifiers("a@example.test")).toEqual([
      storedIdentifier("sign-in-otp-a@example.test"),
      storedIdentifier("email-verification-otp-a@example.test"),
      storedIdentifier("forget-password-otp-a@example.test"),
    ]);
  });
});

describe("negative", () => {
  it("never returns the plain identifier", () => {
    for (const id of codeIdentifiers("a@example.test")) expect(id).not.toContain("@");
  });

  it("different addresses give different identifiers", () => {
    expect(codeIdentifiers("a@example.test")[0]).not.toBe(codeIdentifiers("b@example.test")[0]);
  });
});

describe("edge cases", () => {
  it("lower-cases the address, as Better Auth does before keying a code", () => {
    expect(codeIdentifiers("A@Example.TEST")).toEqual(codeIdentifiers("a@example.test"));
  });

  it("hashes the empty string and Unicode", () => {
    expect(storedIdentifier("")).toBe("47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU");
    expect(storedIdentifier("sign-in-otp-é@example.test")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

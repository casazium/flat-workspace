import { createHash } from "node:crypto";

/**
 * A verification identifier as Better Auth stores it, with `verification.storeIdentifier: "hashed"` (better-auth.ts):
 * the SHA-256 of the identifier, in base64url without padding. Codes are keyed `<type>-otp-<address>`, by the address in
 * lower case. Anything that finds or deletes a code row in SQL goes through this, never the plain identifier.
 */
export function storedIdentifier(identifier: string): string {
  return createHash("sha256").update(identifier).digest("base64url");
}

/**
 * The stored identifiers of the codes Better Auth could hold for this address. Not `change-email`, keyed by user id and the
 * new address: its route isn't among those app.ts forwards, and its row would hold the new address only until it expires.
 */
export function codeIdentifiers(email: string): string[] {
  const address = email.toLowerCase();
  return ["sign-in", "email-verification", "forget-password"].map((type) => storedIdentifier(`${type}-otp-${address}`));
}

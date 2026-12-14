import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Secrets kept in the database encrypted with a key that isn't (decisions 0069 and 0079): a workspace's Slack token
 * and its own AI provider key. AES-256-GCM, laid out as nonce (12), tag (16), ciphertext. `context` is authenticated
 * with it, so a secret moved to another row, or from one use to another, doesn't open.
 */
export const SEAL_KEY_BYTES = 32;

export function seal(key: Buffer, context: string, secret: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(context, "utf8"));
  const sealed = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
}

/** The secret, or null when it was sealed with another key or context, or was changed. */
export function unseal(key: Buffer, context: string, sealed: Buffer): string | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** A 32-byte key from its base64, or a RangeError naming the variable. */
export function readKey(name: string, text: string): Buffer {
  const key = Buffer.from(text, "base64");
  if (key.length !== SEAL_KEY_BYTES || key.toString("base64") !== text) throw new RangeError(`${name} must be 32 random bytes in base64: openssl rand -base64 32`);
  return key;
}

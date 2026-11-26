import { createHash, randomBytes } from "node:crypto";

/** Random secrets for invites and sessions. Only their SHA-256 is stored, so a database leak can't sign anyone in. */
export const newSecret = (): string => randomBytes(32).toString("base64url");
export const hashSecret = (secret: string): string => createHash("sha256").update(secret).digest("hex");
/** A secret as newSecret makes it: 32 random bytes in unpadded base64url. */
export const isSecret = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
export const newId = (prefix: string): string => `${prefix}_${randomBytes(12).toString("base64url")}`;

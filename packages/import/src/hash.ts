import { createHash } from "node:crypto";

/** SHA-256 in hex, by Node's crypto. Browser builds get `hash.browser.ts` instead, through package.json's "imports". */
export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

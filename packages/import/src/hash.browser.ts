import { sha256 as digest } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * SHA-256 in hex, for browser builds (package.json's "imports" picks this file under the "browser" condition). It must
 * equal `hash.ts` for every input, since ids are made from it: strings are hashed as UTF-8, with lone surrogates as
 * U+FFFD, as Node does.
 */
export const sha256 = (data: string | Uint8Array): string => bytesToHex(digest(typeof data === "string" ? utf8ToBytes(data) : data));

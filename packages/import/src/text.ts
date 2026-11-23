import { createHash } from "node:crypto";

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Hash length-prefixed parts, so ("ab", "c") and ("a", "bc") differ. */
export const idOf = (prefix: string, ...parts: (string | number)[]): string =>
  `${prefix}_${sha256(parts.map((p) => `${String(p).length}:${p}`).join("|")).slice(0, 24)}`;

export type Decoded = { text: string; replaced: boolean; encoding: "utf-8" | "utf-16le" | "utf-16be" };

/** UTF-8 (BOM stripped) or UTF-16 with a BOM. Invalid UTF-8 gets replacement characters, and says so. */
export function decodeText(bytes: Uint8Array): Decoded {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : "utf-8";
  try {
    return { text: new TextDecoder(encoding, { fatal: true }).decode(bytes), replaced: false, encoding };
  } catch {
    return { text: new TextDecoder(encoding).decode(bytes), replaced: true, encoding };
  }
}

/** NUL can't be stored in Postgres text, and lone surrogates fail parseDoc. Both become U+FFFD. */
export const clean = (value: string): string => value.replaceAll("\0", "�").toWellFormed();
export const isClean = (value: string): boolean => !value.includes("\0") && value.isWellFormed();

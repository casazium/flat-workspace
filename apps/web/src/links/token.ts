/**
 * A read-only link's token (M2 PR 12c; decisions 0033 and 0034): 256 random bits in unpadded base64url, made on the
 * device. Only its SHA-256 leaves the device; the token itself is in the link's URL, shown once.
 */

/** 43 base64url characters: what apps/server's `LINK_TOKEN` takes. */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** Where a link's page is served. */
export const LINK_PATH = "/s/";

export function newLinkToken(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
  const bytes = random(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** The token's SHA-256, as 64 lowercase hex digits: what the server stores and looks the link up by. */
export async function linkTokenHash(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const linkUrl = (origin: string, token: string): string => `${origin}${LINK_PATH}${token}`;

/** The token in a link's path, `/s/<token>`; null for any other path, or a token of the wrong shape. */
export function tokenOfPath(path: string): string | null {
  if (!path.startsWith(LINK_PATH)) return null;
  const token = path.slice(LINK_PATH.length).replace(/\/$/, "");
  return LINK_TOKEN.test(token) ? token : null;
}

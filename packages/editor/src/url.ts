/**
 * Characters never allowed anywhere in a stored URL: ASCII control characters (the URL parser silently
 * strips tabs and newlines, so "java\tscript:" would otherwise slip through), any whitespace, and
 * invisible format characters (zero-width and directional marks, line/paragraph separators, BOM).
 */
const FORBIDDEN_CHARS = /[\u0000-\u001f\u007f\s\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\ufeff]/u;

/** Canonical web URL prefix: scheme followed by exactly "//" (rejects "https:x", "https:/x" and "https:///x"). */
const WEB_PREFIX = /^https?:\/\/(?!\/)/i;

/** mailto with one plain address: no whitespace, no nested scheme, exactly one "@". */
const MAILTO = /^mailto:[^\s:@]+@[^\s@]+$/i;

/**
 * True for absolute http(s) URLs in canonical form without credentials, and mailto URLs with one address.
 * Rejects javascript:, data:, relative and malformed URLs, and values with control or invisible characters.
 */
export function isSafeUrl(value: unknown): value is string {
  // Backslashes are never needed and the URL parser turns them into "/" in http(s) URLs ("https:\\evil.com" reads as "https://evil.com").
  if (typeof value !== "string" || value === "" || FORBIDDEN_CHARS.test(value) || value.includes("\\")) return false;
  if (/^mailto:/i.test(value)) return MAILTO.test(value);
  if (!WEB_PREFIX.test(value)) return false;
  // Any "@" in the authority means userinfo, even an empty one ("https://@e.com", "https://:@e.com").
  const authority = value.slice(value.indexOf("//") + 2).split(/[/?#]/, 1)[0] as string;
  if (authority.includes("@")) return false;
  try {
    const url = new URL(value);
    return url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

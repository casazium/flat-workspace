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

/** A safe URL that a browser fetches over the web: http or https, never mailto. */
export const isWebUrl = (v: unknown): v is string => isSafeUrl(v) && /^https?:/i.test(v);

/** A host with a dot in it and a part after the last dot, as people type a web address: "example.com", "docs.example.com/a". */
const BARE_HOST = /^[^\s/?#@:]+\.[^\s/?#@:.]{2,}(?::\d{1,5})?(?:[/?#]\S*)?$/u;
/** An email address as people type one. */
const BARE_EMAIL = /^[^\s:@/]+@[^\s@/]+\.[^\s@/]+$/u;

/**
 * What a person typed as a link's address, as a stored link (decision 0125): "example.com" becomes "https://example.com",
 * "ada@example.com" becomes "mailto:ada@example.com". Null for anything `isSafeUrl` rejects, so nothing else is stored.
 */
export function linkHref(typed: string): string | null {
  const text = typed.trim();
  // A scheme is a word and "://", or mailto: a host's port isn't one.
  const href = /^([a-z][a-z0-9+.-]*:\/\/|mailto:)/i.test(text) ? text : BARE_EMAIL.test(text) ? `mailto:${text}` : BARE_HOST.test(text) ? `https://${text}` : text;
  return isSafeUrl(href) ? href : null;
}

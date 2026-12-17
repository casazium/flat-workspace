/**
 * What kind of file an upload is, and how it's named when it's served (M4 PR 1; decision 0060).
 *
 * The kind comes from the file's first bytes, never from its name or the type the browser claimed: only PNG, JPEG, GIF
 * and WebP are images, shown inline. Everything else, SVG and HTML included, is `application/octet-stream` and only ever
 * downloaded, so a file can't run script as this site.
 */

export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type MediaType = (typeof IMAGE_TYPES)[number] | "application/octet-stream";

const starts = (head: Uint8Array, bytes: readonly number[], at = 0) => head.length >= at + bytes.length && bytes.every((b, i) => head[at + i] === b);
const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));

/** The media type of a file with these first bytes. */
export function mediaTypeOf(head: Uint8Array): MediaType {
  if (starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts(head, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(head, ascii("GIF87a")) || starts(head, ascii("GIF89a"))) return "image/gif";
  if (starts(head, ascii("RIFF")) && starts(head, ascii("WEBP"), 8)) return "image/webp";
  return "application/octet-stream";
}

export const isImage = (type: string): boolean => (IMAGE_TYPES as readonly string[]).includes(type);

export const MAX_NAME = 255;

/**
 * A file's name as kept: the last part of whatever path it came with, without control or format characters, trimmed,
 * at most 255 characters (not splitting a surrogate pair), and "file" if nothing is left.
 */
export function safeName(raw: string | undefined): string {
  const last = (raw ?? "").split(/[/\\]/).at(-1) ?? "";
  const clean = last
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .trim();
  const cut = fit(clean, MAX_NAME);
  return cut === "" || cut === "." || cut === ".." ? "file" : cut;
}

/** The extensions an image of each type may be saved under, compared without regard to case (M7 PR 6d). */
export const IMAGE_EXTENSIONS: Readonly<Record<(typeof IMAGE_TYPES)[number], readonly string[]>> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg", "jpe", "jfif"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
};

/** The start of `text` in at most `units` UTF-16 units, ending before the first character that doesn't fit, never in one. */
function fit(text: string, units: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > units) break;
    out += ch;
  }
  return out;
}

/**
 * A file's name as kept, as {@link safeName} makes it, except that an image's name always ends in an extension of its
 * type (M7 PR 6d; decision 0098). An image is served inline under its name, and whoever saves it gets a file that opens
 * as that name says: a PNG named `x.html` would open as a web page. So one whose extension doesn't match keeps its name
 * with the right one added (`x.html.png`), cut so the whole still fits in 255 characters. Other files keep their names:
 * they are only ever downloaded, as `application/octet-stream`.
 */
export function storedName(raw: string | undefined, type: string): string {
  const name = safeName(raw);
  if (!isImage(type)) return name;
  const allowed = IMAGE_EXTENSIONS[type as (typeof IMAGE_TYPES)[number]];
  // Dots and spaces at the end are dropped (some systems drop them anyway), so "x.png." is "x.png" and nothing ends
  // "x..png" or "x .png".
  const stem = name.replace(/[.\s]+$/u, "");
  // An extension is what follows the last dot of a name with something before it: ".png" alone has none.
  const dot = stem.lastIndexOf(".");
  const extension = dot > 0 ? stem.slice(dot + 1).toLowerCase() : "";
  if (allowed.includes(extension)) return stem;
  const suffix = `.${allowed[0]}`;
  const room = MAX_NAME - suffix.length;
  // Cutting can leave a dot or a space at the end again: those go too.
  const cut = fit(stem, room).replace(/[.\s]+$/u, "");
  return `${cut === "" ? "file" : cut}${suffix}`;
}

/**
 * The Content-Disposition header for a file: `inline` for images and `attachment` for everything else, with the name as
 * plain ASCII for old clients and in full as UTF-8 (RFC 6266, RFC 8187).
 */
export function disposition(type: string, name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${isImage(type) ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

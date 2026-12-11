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
  const cut = [...clean].reduce((out, ch) => (out.length + ch.length <= MAX_NAME ? out + ch : out), "");
  return cut === "" || cut === "." || cut === ".." ? "file" : cut;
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

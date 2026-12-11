import { describe, expect, it } from "vitest";
import { disposition, isImage, MAX_NAME, mediaTypeOf, safeName } from "./kind.ts";

/** What kind of file an upload is, from its first bytes, and how its name is kept and sent (M4 PR 1; decision 0060). */

const bytes = (...b: number[]) => new Uint8Array(b);
const text = (t: string) => new TextEncoder().encode(t);

describe("positive", () => {
  it("knows PNG, JPEG, GIF and WebP by their first bytes", () => {
    expect(mediaTypeOf(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0))).toBe("image/png");
    expect(mediaTypeOf(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(mediaTypeOf(text("GIF87a..."))).toBe("image/gif");
    expect(mediaTypeOf(text("GIF89a..."))).toBe("image/gif");
    expect(mediaTypeOf(text("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) expect(isImage(type)).toBe(true);
  });

  it("serves images inline and everything else as a download, naming the file both ways", () => {
    expect(disposition("image/png", "a.png")).toBe(`inline; filename="a.png"; filename*=UTF-8''a.png`);
    expect(disposition("application/octet-stream", "notes.txt")).toBe(`attachment; filename="notes.txt"; filename*=UTF-8''notes.txt`);
  });

  it("keeps an ordinary name as it is", () => {
    expect(safeName("Q1 report (final).pdf")).toBe("Q1 report (final).pdf");
  });
});

describe("negative", () => {
  it("treats SVG, HTML, scripts and anything unknown as a download, whatever they claim", () => {
    for (const body of [`<svg xmlns="http://www.w3.org/2000/svg">`, "<!doctype html><script>", "%PDF-1.7", "PK\u0003\u0004", "RIFF\0\0\0\0WAVEfmt "]) {
      expect(mediaTypeOf(text(body)), body).toBe("application/octet-stream");
    }
    expect(isImage("image/svg+xml")).toBe(false);
    expect(isImage("text/html")).toBe(false);
  });

  it("drops paths, control and direction characters from names", () => {
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("a\\b\\c.txt")).toBe("c.txt");
    expect(safeName("evil‮fdp.exe")).toBe("evilfdp.exe");
    expect(safeName("line\nbreak .txt")).toBe("linebreak.txt");
  });

  it("names a file with nothing left 'file'", () => {
    for (const raw of [undefined, "", "   ", ".", "..", "dir/", "\u0000\u0001"]) expect(safeName(raw), JSON.stringify(raw)).toBe("file");
  });

  it("keeps quotes, backslashes and non-ASCII out of the plain name in the header", () => {
    expect(disposition("application/octet-stream", `say "hi"\\.txt`)).toBe(`attachment; filename="say _hi__.txt"; filename*=UTF-8''say%20%22hi%22%5C.txt`);
  });
});

describe("edge cases", () => {
  it("needs the whole signature: a file shorter than it, or empty, is not an image", () => {
    expect(mediaTypeOf(bytes())).toBe("application/octet-stream");
    expect(mediaTypeOf(bytes(0x89, 0x50, 0x4e))).toBe("application/octet-stream");
    expect(mediaTypeOf(bytes(0xff, 0xd8))).toBe("application/octet-stream");
    expect(mediaTypeOf(text("RIFF\0\0\0\0WEB"))).toBe("application/octet-stream");
  });

  it("cuts a long name at 255 characters without splitting a character", () => {
    expect(safeName("a".repeat(300))).toHaveLength(MAX_NAME);
    const emoji = safeName("😀".repeat(200));
    expect(emoji.length).toBeLessThanOrEqual(MAX_NAME);
    expect(emoji).toBe("😀".repeat(127));
    expect(safeName(`${"a".repeat(254)}😀`)).toBe("a".repeat(254));
  });

  it("composes a name to NFC, and encodes characters RFC 8187 reserves", () => {
    expect(safeName("é.txt")).toBe("é.txt");
    expect(disposition("image/gif", "it's (1)*.gif")).toBe(`inline; filename="it's (1)*.gif"; filename*=UTF-8''it%27s%20%281%29%2A.gif`);
  });
});

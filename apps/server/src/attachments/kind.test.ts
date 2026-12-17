import { describe, expect, it } from "vitest";
import { disposition, IMAGE_EXTENSIONS, IMAGE_TYPES, isImage, MAX_NAME, mediaTypeOf, safeName, storedName } from "./kind.ts";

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

  it("keeps an image's name whose extension matches its type, in any case (M7 PR 6d)", () => {
    for (const type of IMAGE_TYPES) {
      for (const extension of IMAGE_EXTENSIONS[type]) {
        expect(storedName(`photo.${extension}`, type)).toBe(`photo.${extension}`);
        expect(storedName(`Photo.${extension.toUpperCase()}`, type)).toBe(`Photo.${extension.toUpperCase()}`);
      }
    }
    expect(storedName("a.b.jpeg", "image/jpeg")).toBe("a.b.jpeg");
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

  it("adds the right extension to an image named as something else, or as another image type", () => {
    expect(storedName("x.html", "image/png")).toBe("x.html.png");
    expect(storedName("invoice.pdf", "image/jpeg")).toBe("invoice.pdf.jpg");
    expect(storedName("logo.png", "image/gif")).toBe("logo.png.gif");
    expect(storedName("x.svg", "image/webp")).toBe("x.svg.webp");
    expect(storedName("photo", "image/png")).toBe("photo.png");
    expect(storedName("run.exe", "image/png")).toBe("run.exe.png");
  });

  it("leaves the names of files that aren't images as they are, whatever they end in", () => {
    for (const name of ["x.html", "x.png", "photo", "a.exe"]) expect(storedName(name, "application/octet-stream")).toBe(name);
    expect(storedName("../../x.html", "application/octet-stream")).toBe("x.html");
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
    // What follows a character that doesn't fit is cut with it, never kept from further on.
    expect(safeName(`${"a".repeat(254)}😀x`)).toBe("a".repeat(254));
  });

  it("treats a name that is only an extension as having none, and drops dots and spaces at its end", () => {
    expect(storedName(".png", "image/png")).toBe(".png.png");
    expect(storedName("x.png.", "image/png")).toBe("x.png");
    expect(storedName("x.png . ", "image/png")).toBe("x.png");
    expect(storedName("x.", "image/gif")).toBe("x.gif");
    expect(storedName("....", "image/gif")).toBe("file.gif");
    expect(storedName(undefined, "image/png")).toBe("file.png");
    expect(storedName("", "image/webp")).toBe("file.webp");
  });

  it("cuts an image's long name so its extension still fits in 255 characters, without splitting a character", () => {
    expect(storedName(`${"a".repeat(300)}.png`, "image/png")).toHaveLength(MAX_NAME);
    expect(storedName(`${"a".repeat(255)}`, "image/png")).toBe(`${"a".repeat(251)}.png`);
    // 255 characters with the wrong extension: what's cut is the end, wrong extension and all.
    expect(storedName(`${"a".repeat(250)}.html`, "image/webp")).toBe(`${"a".repeat(250)}.webp`);
    const emoji = storedName("😀".repeat(200), "image/jpeg");
    expect(emoji).toBe(`${"😀".repeat(125)}.jpg`);
    expect(emoji.length).toBeLessThanOrEqual(MAX_NAME);
    expect(storedName(`${"a".repeat(250)}😀`, "image/png")).toBe(`${"a".repeat(250)}.png`);
    expect(storedName(`${"a".repeat(250)}😀x`, "image/png")).toBe(`${"a".repeat(250)}.png`);
    // A cut that ends at a dot or a space drops it, as a name that ends so does.
    expect(storedName(`${"a".repeat(249)}. tail`, "image/png")).toBe(`${"a".repeat(249)}.png`);
    expect(storedName(`${"a".repeat(250)} tail`, "image/png")).toBe(`${"a".repeat(250)}.png`);
    expect(storedName(`${".".repeat(300)}x`, "image/png")).toBe("file.png");
  });

  it("keeps a Unicode image name with the right extension, and adds one to one without", () => {
    expect(storedName("写真 🎉.JPG", "image/jpeg")).toBe("写真 🎉.JPG");
    expect(storedName("Résumé", "image/png")).toBe("Résumé.png");
  });

  it("composes a name to NFC, and encodes characters RFC 8187 reserves", () => {
    expect(safeName("é.txt")).toBe("é.txt");
    expect(disposition("image/gif", "it's (1)*.gif")).toBe(`inline; filename="it's (1)*.gif"; filename*=UTF-8''it%27s%20%281%29%2A.gif`);
  });
});

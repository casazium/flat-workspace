import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { icon } from "./icons.ts";
import { installable, installFiles, MANIFEST } from "./manifest.ts";

/** An icon's pixels, read back with nothing of the code that wrote them but the PNG format. */
function read(png: Uint8Array) {
  const file = Buffer.from(png);
  expect(file.subarray(0, 8).toString("latin1")).toBe("\x89PNG\r\n\x1a\n");
  const chunks: Array<{ type: string; data: Buffer }> = [];
  for (let at = 8; at < file.length; ) {
    const length = file.readUInt32BE(at);
    chunks.push({ type: file.toString("latin1", at + 4, at + 8), data: file.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
  }
  const size = chunks[0]!.data.readUInt32BE(0);
  const pixels = inflateSync(chunks[1]!.data);
  const at = (x: number, y: number) => [...pixels.subarray(Math.floor(y * size) * (size * 4 + 1) + 1 + Math.floor(x * size) * 4).subarray(0, 4)];
  return { types: chunks.map((c) => c.type), size, height: chunks[0]!.data.readUInt32BE(4), bytes: pixels.length, at };
}
const GREEN = [31, 122, 92, 255];
const WHITE = [255, 255, 255, 255];

describe("positive", () => {
  it("draws the mark: white blocks on green, with round corners or none", () => {
    const round = read(icon(192));
    expect(round).toMatchObject({ types: ["IHDR", "IDAT", "IEND"], size: 192, height: 192, bytes: 192 * (192 * 4 + 1) });
    expect(round.at(0, 0)).toEqual([0, 0, 0, 0]);
    const full = read(icon(180, true));
    for (const [x, y] of [[0, 0], [0.99, 0], [0, 0.99], [0.99, 0.99]] as const) expect(full.at(x, y)).toEqual(GREEN);
    for (const i of [round, full]) {
      expect(i.at(0.5, 0.33)).toEqual(WHITE);
      expect(i.at(0.35, 0.6)).toEqual(WHITE);
      expect(i.at(0.485, 0.6)).toEqual(GREEN);
      expect(i.at(0.5, 0.1)).toEqual(GREEN);
    }
  });

  it("names icons that are in the build, each the size it says", () => {
    const files = installFiles();
    const manifest = JSON.parse(String(files["manifest.webmanifest"])) as typeof MANIFEST;
    expect(manifest).toMatchObject({ name: "Workspace", short_name: "Workspace", id: "/", start_url: "/", scope: "/", display: "standalone" });
    expect(manifest.icons.map((i) => i.purpose)).toEqual(["any", "any", "maskable"]);
    for (const i of manifest.icons) {
      const size = read(files[i.src.slice(1)] as Uint8Array).size;
      expect(i.sizes).toBe(`${size}x${size}`);
    }
    expect(read(files["icons/apple-180.png"] as Uint8Array).size).toBe(180);
  });
});

describe("negative", () => {
  it("never puts the mark outside the part of a maskable icon every system shows", () => {
    const i = read(icon(512, true));
    for (let x = 0; x < 1; x += 1 / 64) {
      for (let y = 0; y < 1; y += 1 / 64) if (Math.hypot(x - 0.5, y - 0.5) > 0.4) expect(i.at(x, y), `${x},${y}`).toEqual(GREEN);
    }
  });

  it("refuses a page with no head to put the tags in", () => {
    expect(() => installable("<p>hi</p>", "v")).toThrow("no </head>");
  });
});

describe("edge cases", () => {
  it("names only files the page's policy lets it load, and every one it names is there", () => {
    const files = installFiles();
    const page = installable("<head>\n</head>", "abc");
    const named = [...page.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!);
    expect(named).toHaveLength(3);
    for (const href of named) expect(Object.keys(files)).toContain(href.slice(1));
    expect(page).toMatch(/<meta name="app-version" content="abc" \/>\n<\/head>$/);
  });

  it("draws the smallest icon there is, and the same bytes each time", () => {
    expect(read(icon(1, true)).size).toBe(1);
    expect(icon(48).equals(icon(48))).toBe(true);
  });
});

import { writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";
import { writeZip } from "@workspace/import/testing/zip";

/**
 * The M4 plan's import target as an export (M4 PR 5): 1,000 Markdown pages in 10 folders, 200 images (a different
 * 96 × 96 picture each, about 28 KB, which doesn't compress), and a 10,000-row CSV of six columns. Each page has a
 * heading, a paragraph, a list, a link to the next page, and the first 200 one image each. Deterministic, so every
 * run imports the same bytes. `node apps/web/bench/import-export.ts out.zip` writes it, to time an import by hand
 * (on staging, say: docs/demos/m4-import.md).
 */

export const PAGES = 1_000;
export const FOLDERS = 10;
export const IMAGES = 200;
export const ROWS = 10_000;
const SIDE = 96;

/** A small deterministic generator, so the pictures are noise but the same noise every run. */
function noise(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) & 0xff;
  };
}

function chunk(type: string, data: Uint8Array): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** A valid RGB PNG of noise, different for each `n`. */
export function picture(n: number): Uint8Array {
  const next = noise(n * 2_654_435_761);
  const raw = Buffer.alloc((SIDE * 3 + 1) * SIDE);
  for (let y = 0; y < SIDE; y++) {
    raw[y * (SIDE * 3 + 1)] = 0;
    for (let x = 0; x < SIDE * 3; x++) raw[y * (SIDE * 3 + 1) + 1 + x] = next();
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIDE, 0);
  ihdr.writeUInt32BE(SIDE, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new Uint8Array(Buffer.concat([signature, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]));
}

const text = (s: string) => new TextEncoder().encode(s);
const pad = (n: number, width: number) => String(n).padStart(width, "0");
export const STATUSES = ["Backlog", "Todo", "Doing", "Review", "Done"];

/** The export's files, as a ZIP's entries. */
export function exportEntries(): { name: string; data: Uint8Array }[] {
  const entries: { name: string; data: Uint8Array }[] = [{ name: "Handbook/Welcome.md", data: text("# Welcome\n\nThe handbook, the figures and the ledger.\n") }];
  const perFolder = PAGES / FOLDERS;
  for (let p = 0; p < PAGES; p++) {
    const folder = Math.floor(p / perFolder);
    const within = p % perFolder;
    const next = `Page ${pad(folder, 2)}-${pad((within + 1) % perFolder, 3)}.md`;
    const figure = p < IMAGES ? `\n![Figure ${p}](../figures/figure-${pad(p, 3)}.png)\n` : "";
    const body = [
      `# Page ${pad(folder, 2)}-${pad(within, 3)}`,
      "",
      `Notes for section ${folder}, page ${within}. See [the next page](${next.replaceAll(" ", "%20")}).`,
      "",
      "- First point",
      "- Second point, with **bold** text",
      "- Third point",
      figure,
    ].join("\n");
    entries.push({ name: `Handbook/Section ${pad(folder, 2)}/Page ${pad(folder, 2)}-${pad(within, 3)}.md`, data: text(body) });
  }
  for (let i = 0; i < IMAGES; i++) entries.push({ name: `Handbook/figures/figure-${pad(i, 3)}.png`, data: picture(i + 1) });
  const rows = Array.from({ length: ROWS }, (_, i) => {
    const n = i + 1;
    return `Entry ${pad(n, 5)},${(n * 7919) % ROWS},2026-${pad((n % 12) + 1, 2)}-${pad((n % 28) + 1, 2)},${STATUSES[n % STATUSES.length]},${n % 3 === 0 ? "true" : "false"},https://example.com/entries/${n}`;
  });
  entries.push({ name: "Handbook/ledger.csv", data: text(`Name,Amount,When,Status,Done,Link\n${rows.join("\n")}\n`) });
  return entries;
}

export const benchExport = (): Uint8Array => writeZip(exportEntries());

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = process.argv[2];
  if (!out) throw new Error("usage: node apps/web/bench/import-export.ts out.zip");
  writeFileSync(out, benchExport());
  console.log(`wrote ${out}`);
}

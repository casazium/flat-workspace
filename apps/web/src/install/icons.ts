import { crc32, deflateSync } from "node:zlib";

/**
 * The app's icons, drawn when it is built (M1b PR 1; decision 0072): white blocks on the app's green. A neutral mark of
 * our own until the product's name is cleared. Drawn in code so there is no image file to keep in step, and changing the
 * mark is changing the numbers below.
 */
const GREEN = [31, 122, 92] as const;
const WHITE = [255, 255, 255] as const;

type Box = { x: number; y: number; w: number; h: number; r: number };
/** A heading, and two blocks beside each other under it, in parts of the icon's width. */
const MARK: readonly Box[] = [
  { x: 0.25, y: 0.27, w: 0.5, h: 0.13, r: 0.035 },
  { x: 0.25, y: 0.47, w: 0.2, h: 0.26, r: 0.035 },
  { x: 0.52, y: 0.47, w: 0.23, h: 0.26, r: 0.035 },
];
const inside = (b: Box, x: number, y: number): boolean => {
  const dx = Math.max(b.x + b.r - x, x - (b.x + b.w - b.r), 0);
  const dy = Math.max(b.y + b.r - y, y - (b.y + b.h - b.r), 0);
  return dx * dx + dy * dy <= b.r * b.r;
};

/** Samples per pixel along each side, for smooth edges. */
const SAMPLES = 4;
const CORNERS = [SAMPLES - 1, SAMPLES * (SAMPLES - 1), SAMPLES * SAMPLES - 1];

/**
 * One square icon as PNG bytes. `full`: the green reaches the edges, for systems that cut the shape themselves (a
 * maskable icon, or an iPhone's Home Screen, which shows transparent corners black); otherwise the corners are round.
 */
export function icon(size: number, full = false): Buffer {
  const card: Box = { x: 0, y: 0, w: 1, h: 1, r: full ? 0 : 0.2 };
  const rows = Buffer.alloc(size * (1 + size * 4));
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const count = [0, 0, 0];
      const sample = (s: number) => {
        const x = (px + ((s % SAMPLES) + 0.5) / SAMPLES) / size;
        const y = (py + (Math.floor(s / SAMPLES) + 0.5) / SAMPLES) / size;
        return !inside(card, x, y) ? 0 : MARK.some((b) => inside(b, x, y)) ? 2 : 1;
      };
      // Most pixels are one color: where the corners agree, the rest needn't be looked at.
      const corner = sample(0);
      if (CORNERS.every((s) => sample(s) === corner)) count[corner] = SAMPLES * SAMPLES;
      else for (let s = 0; s < SAMPLES * SAMPLES; s++) count[sample(s)]!++;
      const [, green, white] = count as [number, number, number];
      const seen = green + white;
      if (seen === 0) continue;
      const at = py * (1 + size * 4) + 1 + px * 4;
      for (let c = 0; c < 3; c++) rows[at + c] = Math.round((GREEN[c]! * green + WHITE[c]! * white) / seen);
      rows[at + 3] = Math.round((255 * seen) / (SAMPLES * SAMPLES));
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  // 8 bits a channel, with transparency.
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", head), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

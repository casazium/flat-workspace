import { deflateSync } from "fflate";
import { crc32 } from "./crc32.ts";

/**
 * Writes ZIP archives for tests, including ones no honest archiver would: sizes, checksums, flags and attributes can
 * all be set by hand. Fixtures are written in-house (CLAUDE.md), so archives are built here rather than committed.
 */
export type WriteEntry = {
  name: string | Uint8Array;
  data?: Uint8Array | string;
  method?: number;
  /** Bytes written as the entry's data, in place of compressing `data`. */
  raw?: Uint8Array;
  flags?: number;
  utf8?: boolean;
  host?: number;
  external?: number;
  crc?: number;
  size?: number;
  compressed?: number;
  extra?: Uint8Array;
  /** Sizes and checksum left out of the local header and written after the data. */
  descriptor?: boolean;
  /** Sizes and offset given in a ZIP64 extra field. */
  zip64?: boolean;
};
export type WriteOptions = { comment?: Uint8Array; zip64End?: boolean; disk?: number };

const enc = new TextEncoder();
const bytes = (x: Uint8Array | string | undefined) => (x === undefined ? new Uint8Array() : typeof x === "string" ? enc.encode(x) : x);

class Out {
  parts: Uint8Array[] = [];
  length = 0;
  put(b: Uint8Array) {
    this.parts.push(b);
    this.length += b.length;
  }
  fields(...values: [number, 2 | 4 | 8][]) {
    const b = new Uint8Array(values.reduce((n, [, w]) => n + w, 0));
    const v = new DataView(b.buffer);
    let at = 0;
    for (const [value, width] of values) {
      if (width === 2) v.setUint16(at, value, true);
      else if (width === 4) v.setUint32(at, value >>> 0, true);
      else v.setBigUint64(at, BigInt(value), true);
      at += width;
    }
    this.put(b);
  }
  done(): Uint8Array {
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

export function extraField(id: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + body.length);
  const v = new DataView(out.buffer);
  v.setUint16(0, id, true);
  v.setUint16(2, body.length, true);
  out.set(body, 4);
  return out;
}

/** An Info-ZIP Unicode path field for a name stored as `raw`. */
export function unicodePath(raw: Uint8Array, name: string, crc = crc32(raw)): Uint8Array {
  const utf8 = enc.encode(name);
  const body = new Uint8Array(5 + utf8.length);
  body[0] = 1;
  new DataView(body.buffer).setUint32(1, crc, true);
  body.set(utf8, 5);
  return extraField(0x7075, body);
}

export function writeZip(entries: readonly WriteEntry[], options: WriteOptions = {}): Uint8Array {
  const out = new Out();
  const central = new Out();
  for (const e of entries) {
    const name = typeof e.name === "string" ? enc.encode(e.name) : e.name;
    const data = bytes(e.data);
    const method = e.method ?? 8;
    const body = e.raw ?? (method === 8 ? deflateSync(data) : data);
    const crc = e.crc ?? crc32(data);
    const size = e.size ?? data.length;
    const compressed = e.compressed ?? body.length;
    const flags = (e.flags ?? 0) | (e.utf8 ? 1 << 11 : 0) | (e.descriptor ? 1 << 3 : 0);
    const offset = out.length;
    const z64 = e.zip64 ? extraField(0x0001, (() => {
      const b = new Uint8Array(24);
      const v = new DataView(b.buffer);
      v.setBigUint64(0, BigInt(size), true);
      v.setBigUint64(8, BigInt(compressed), true);
      v.setBigUint64(16, BigInt(offset), true);
      return b;
    })()) : new Uint8Array();
    const extra = new Uint8Array([...z64, ...bytes(e.extra)]);
    const big = (n: number) => (e.zip64 ? 0xffffffff : n);
    const hidden = (n: number) => (e.descriptor ? 0 : n);
    out.fields([0x04034b50, 4], [20, 2], [flags, 2], [method, 2], [0, 2], [0, 2], [hidden(crc), 4], [hidden(big(compressed)), 4], [hidden(big(size)), 4], [name.length, 2], [extra.length, 2]);
    out.put(name);
    out.put(extra);
    out.put(body);
    if (e.descriptor) out.fields([0x08074b50, 4], [crc, 4], [compressed, 4], [size, 4]);
    central.fields([0x02014b50, 4], [((e.host ?? 3) << 8) | 20, 2], [20, 2], [flags, 2], [method, 2], [0, 2], [0, 2], [crc, 4], [big(compressed), 4], [big(size), 4], [name.length, 2], [extra.length, 2], [0, 2], [0, 2], [0, 2], [e.external ?? 0o100644 << 16, 4], [big(offset), 4]);
    central.put(name);
    central.put(extra);
  }
  const directoryOffset = out.length;
  const directory = central.done();
  out.put(directory);
  if (options.zip64End) {
    const end64At = out.length;
    out.fields([0x06064b50, 4], [44, 8], [45, 2], [45, 2], [0, 4], [0, 4], [entries.length, 8], [entries.length, 8], [directory.length, 8], [directoryOffset, 8]);
    out.fields([0x07064b50, 4], [0, 4], [end64At, 8], [1, 4]);
  }
  const comment = options.comment ?? new Uint8Array();
  const count = options.zip64End ? 0xffff : entries.length;
  out.fields([0x06054b50, 4], [options.disk ?? 0, 2], [0, 2], [count, 2], [count, 2], [options.zip64End ? 0xffffffff : directory.length, 4], [options.zip64End ? 0xffffffff : directoryOffset, 4], [comment.length, 2]);
  out.put(comment);
  return out.done();
}

/**
 * A DEFLATE stream of zeros, written directly rather than compressed: one fixed-Huffman block holding a literal zero,
 * then `matches` copies of 258 bytes from one byte back. It inflates to 1 + 258 × matches zeros, about 160 times its
 * own size, and costs next to nothing to build, where compressing megabytes is slow under coverage on CI.
 */
export function zerosStream(matches: number): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  const put = (value: number, count: number) => {
    for (let i = 0; i < count; i++) {
      buffer |= ((value >>> i) & 1) << bits;
      if (++bits === 8) {
        out.push(buffer);
        buffer = 0;
        bits = 0;
      }
    }
  };
  // Huffman codes go most significant bit first.
  const code = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) put((value >>> i) & 1, 1);
  };
  put(1, 1); // the last block
  put(1, 2); // fixed Huffman codes
  code(0b00110000, 8); // literal 0
  for (let i = 0; i < matches; i++) {
    code(0b11000101, 8); // length 258 (code 285)
    code(0, 5); // distance 1 (code 0)
  }
  code(0, 7); // end of block
  if (bits > 0) out.push(buffer);
  return Uint8Array.from(out);
}

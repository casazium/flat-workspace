import { open, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import { crc32, deflateRaw } from "node:zlib";

/**
 * Writes a ZIP to a file as its entries come (docs/design/workspace-export.md, "Making the export"). `fflate`'s
 * streaming writer has no ZIP64, which an archive needs past 4 GB or 65,535 entries, so the records are written here:
 * text compressed, attachments stored as they are. Each entry's header holds its real size and checksum, filled in once
 * known, rather than a descriptor after the data, which some readers of stored entries can't follow.
 *
 * Only the list of entries is held in memory.
 */

const deflate = promisify(deflateRaw) as (data: Uint8Array) => Promise<Buffer>;

const U16 = 0xffff;
const U32 = 0xffffffff;
/** Where a size, an offset or a count no longer fits its old field. Tests set them low. */
export type ZipLimits = { readonly max32: number; readonly max16: number };
export const ZIP_LIMITS: ZipLimits = { max32: U32, max16: U16 };

type Field = readonly [value: number, width: 2 | 4 | 8];
function fields(...values: Field[]): Buffer {
  const out = Buffer.alloc(values.reduce((n, [, w]) => n + w, 0));
  let at = 0;
  for (const [value, width] of values) {
    if (width === 2) out.writeUInt16LE(value, at);
    else if (width === 4) out.writeUInt32LE(value, at);
    else out.writeBigUInt64LE(BigInt(value), at);
    at += width;
  }
  return out;
}

/** A moment as MS-DOS writes one, in UTC: a date and a time, from 1980 to 2107, to two seconds. */
export function dosTime(at: Date): { date: number; time: number } {
  const year = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107);
  return {
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | (at.getUTCSeconds() >> 1),
  };
}

const UTF8_NAMES = 1 << 11;
/** Made by version 4.5 (ZIP64) on Unix, so the mode below is read. */
const MADE_BY = (3 << 8) | 45;
/** An ordinary file its owner may read and write. */
const FILE_MODE = (0o100600 * 0x10000) >>> 0;
const STORED = 0;
const DEFLATED = 8;

export class ZipFileWriter {
  private readonly handle: FileHandle;
  private readonly limits: ZipLimits;
  private readonly stamp: { date: number; time: number };
  private at = 0;
  private count = 0;
  private readonly directory: Buffer[] = [];

  private constructor(handle: FileHandle, made: Date, limits: ZipLimits) {
    this.handle = handle;
    this.limits = limits;
    this.stamp = dosTime(made);
  }

  /** A new file at `path`, readable only by the server's own user; refused if something is already there. */
  static async create(path: string, made: Date, limits: ZipLimits = ZIP_LIMITS): Promise<ZipFileWriter> {
    return new ZipFileWriter(await open(path, "wx", 0o600), made, limits);
  }

  private async put(bytes: Uint8Array, at = this.at): Promise<void> {
    for (let done = 0; done < bytes.length; ) done += (await this.handle.write(bytes, done, bytes.length - done, at + done)).bytesWritten;
    if (at === this.at) this.at += bytes.length;
  }

  private header(name: Buffer, method: number, crc: number, compressed: number, size: number): Buffer {
    const big = compressed >= this.limits.max32 || size >= this.limits.max32;
    const extra = big ? fields([1, 2], [16, 2], [size, 8], [compressed, 8]) : Buffer.alloc(0);
    return Buffer.concat([
      fields([0x04034b50, 4], [big ? 45 : 20, 2], [UTF8_NAMES, 2], [method, 2], [this.stamp.time, 2], [this.stamp.date, 2], [crc, 4], [big ? U32 : compressed, 4], [big ? U32 : size, 4], [name.length, 2], [extra.length, 2]),
      name,
      extra,
    ]);
  }

  private list(name: Buffer, method: number, crc: number, compressed: number, size: number, offset: number): void {
    const bigSizes = compressed >= this.limits.max32 || size >= this.limits.max32;
    const bigOffset = offset >= this.limits.max32;
    const wide: Field[] = [...(bigSizes ? ([[size, 8], [compressed, 8]] as Field[]) : []), ...(bigOffset ? ([[offset, 8]] as Field[]) : [])];
    const extra = wide.length === 0 ? Buffer.alloc(0) : fields([1, 2], [wide.length * 8, 2], ...wide);
    this.directory.push(
      fields(
        [0x02014b50, 4], [MADE_BY, 2], [wide.length > 0 ? 45 : 20, 2], [UTF8_NAMES, 2], [method, 2], [this.stamp.time, 2], [this.stamp.date, 2], [crc, 4],
        [bigSizes ? U32 : compressed, 4], [bigSizes ? U32 : size, 4], [name.length, 2], [extra.length, 2], [0, 2], [0, 2], [0, 2], [FILE_MODE, 4], [bigOffset ? U32 : offset, 4],
      ),
      name,
      extra,
    );
    this.count++;
  }

  private static nameOf(path: string): Buffer {
    const name = Buffer.from(path, "utf8");
    if (name.length === 0 || name.length > U16) throw new RangeError("an entry's name must be 1 to 65,535 bytes");
    return name;
  }

  /** An entry whose bytes are in memory, compressed. */
  async add(path: string, data: Uint8Array): Promise<void> {
    const name = ZipFileWriter.nameOf(path);
    const body = await deflate(data);
    const crc = crc32(data);
    const offset = this.at;
    await this.put(this.header(name, DEFLATED, crc, body.length, data.length));
    await this.put(body);
    this.list(name, DEFLATED, crc, body.length, data.length, offset);
  }

  /** An entry read as it is written, stored as it is; it must be exactly `size` bytes. */
  async store(path: string, chunks: AsyncIterable<Uint8Array>, size: number): Promise<void> {
    const name = ZipFileWriter.nameOf(path);
    const offset = this.at;
    await this.put(this.header(name, STORED, 0, size, size));
    let crc = 0;
    let written = 0;
    for await (const chunk of chunks) {
      written += chunk.length;
      if (written > size) break;
      crc = crc32(chunk, crc);
      await this.put(chunk);
    }
    // Without the path: this is logged, and a file's name is its owner's.
    if (written !== size) throw new Error(`an entry holds ${written > size ? "more" : "fewer"} bytes than its record says`);
    // The checksum's place in the header just written.
    await this.put(fields([crc, 4]), offset + 14);
    this.list(name, STORED, crc, size, size, offset);
  }

  /** Writes the list of entries, and closes the file once it is on disk. Returns its size. */
  async finish(): Promise<number> {
    const start = this.at;
    const directory = Buffer.concat(this.directory);
    await this.put(directory);
    const { max16, max32 } = this.limits;
    const big = this.count >= max16 || directory.length >= max32 || start >= max32;
    if (big) {
      const end = this.at;
      await this.put(fields([0x06064b50, 4], [44, 8], [MADE_BY, 2], [45, 2], [0, 4], [0, 4], [this.count, 8], [this.count, 8], [directory.length, 8], [start, 8]));
      await this.put(fields([0x07064b50, 4], [0, 4], [end, 8], [1, 4]));
    }
    const count = big ? U16 : this.count;
    await this.put(fields([0x06054b50, 4], [0, 2], [0, 2], [count, 2], [count, 2], [big ? U32 : directory.length, 4], [big ? U32 : start, 4], [0, 2]));
    await this.handle.sync();
    await this.handle.close();
    return this.at;
  }

  /** Closes the file as it is, after a failure; the caller deletes it. */
  async abandon(): Promise<void> {
    await this.handle.close().catch(() => {});
  }
}

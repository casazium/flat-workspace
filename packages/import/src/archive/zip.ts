import { Inflate } from "fflate";
import { LIMITS } from "../limits.ts";
import { because, type Reason } from "../reasons.ts";
import { crc32 } from "./crc32.ts";
import { decodeCp437 } from "./cp437.ts";
import { HiddenFolders, isNoisePath, type Ignored } from "./noise.ts";
import type { ByteSource } from "./source.ts";

/**
 * A ZIP reader that trusts nothing the archive declares (import-check plan, section 4). The central directory is read
 * once and capped; each entry is inflated a small piece at a time, counting the bytes actually produced against the
 * caller's limit and the size the archive declared, so neither a bomb nor a lying header gets more than a few
 * megabytes past a limit. fflate only inflates; the container is parsed here (decision 0058).
 */

/** A refusal, with the reason the report shows. */
export class ArchiveError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(reason.text);
    this.reason = reason;
  }
}
const damaged = (detail: string) => new ArchiveError(because("archive-damaged", { detail }));

/** An entry that can be read. `read` refuses with an ArchiveError rather than produce more than `limit` bytes. */
export type ZipFile = { path: string; size: number; read(limit: number): Promise<Uint8Array> };
export type ZipListing = { files: ZipFile[]; refused: { path: string; reason: Reason }[]; ignored: Ignored[]; truncated: boolean };

/** Compressed bytes per push: DEFLATE expands at most about 1,032 times, so one push yields at most about 8 MB. */
export const INFLATE_CHUNK = 8 * 1024;
/** How much compressed data is read from the source at once. */
const READ_WINDOW = 1024 * 1024;
/** The largest central directory read: 5,000 entries with long names and extras fit easily. */
const MAX_DIRECTORY = 64 * 1024 * 1024;

const SIG = { end: 0x06054b50, end64: 0x06064b50, locator64: 0x07064b50, central: 0x02014b50, local: 0x04034b50 } as const;
const FLAG = { encrypted: 1 << 0 } as const;
const HOST_UNIX = 3;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u64 = (v: DataView, at: number): number => {
  const n = v.getBigUint64(at, true);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw damaged("size out of range");
  return Number(n);
};

async function readExactly(source: ByteSource, offset: number, length: number): Promise<Uint8Array> {
  if (offset < 0 || length < 0 || offset + length > source.size) throw damaged("points past the end of the archive");
  const bytes = await source.read(offset, length);
  if (bytes.length !== length) throw damaged("couldn't read the archive");
  return bytes;
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
function decodeName(raw: Uint8Array, extras: Map<number, Uint8Array>): string {
  // Info-ZIP's Unicode path field wins when it matches the name it was written for.
  const unicode = extras.get(0x7075);
  if (unicode && unicode.length >= 5 && unicode[0] === 1 && view(unicode).getUint32(1, true) === crc32(raw)) {
    try {
      return utf8.decode(unicode.subarray(5));
    } catch {
      // A broken field: fall back on the name itself.
    }
  }
  // UTF-8 whenever it is valid, whatever the flag says: archivers often leave the flag off. Otherwise CP437, which
  // also keeps a wrongly flagged name's bytes visible rather than failing the archive.
  try {
    return utf8.decode(raw);
  } catch {
    return decodeCp437(raw);
  }
}

function parseExtras(extra: Uint8Array): Map<number, Uint8Array> {
  const out = new Map<number, Uint8Array>();
  const v = view(extra);
  for (let at = 0; at + 4 <= extra.length; ) {
    const id = v.getUint16(at, true);
    const size = v.getUint16(at + 2, true);
    if (at + 4 + size > extra.length) break;
    if (!out.has(id)) out.set(id, extra.subarray(at + 4, at + 4 + size));
    at += 4 + size;
  }
  return out;
}

type End = { entries: number; directorySize: number; directoryOffset: number };

async function findEnd(source: ByteSource): Promise<End> {
  const tailLength = Math.min(source.size, 22 + 0xffff);
  const tailStart = source.size - tailLength;
  const tail = await source.read(tailStart, tailLength);
  const v = view(tail);
  for (let at = tail.length - 22; at >= 0; at--) {
    if (v.getUint32(at, true) !== SIG.end) continue;
    let entries = v.getUint16(at + 10, true);
    let directorySize = v.getUint32(at + 12, true);
    let directoryOffset = v.getUint32(at + 16, true);
    // The signature can appear inside a comment. The real record's comment runs to the end of the file, or (with
    // something appended after it) its directory ends right where the record starts.
    const reachesEnd = at + 22 + v.getUint16(at + 20, true) === tail.length;
    if (!reachesEnd && directoryOffset + directorySize !== tailStart + at) continue;
    if (v.getUint16(at + 4, true) !== 0 || v.getUint16(at + 6, true) !== 0) throw damaged("split across several files");
    if (entries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
      const locatorAt = tailStart + at - 20;
      if (locatorAt < 0) throw damaged("ZIP64 record missing");
      const locator = view(await readExactly(source, locatorAt, 20));
      if (locator.getUint32(0, true) !== SIG.locator64) throw damaged("ZIP64 record missing");
      const end64 = view(await readExactly(source, u64(locator, 8), 56));
      if (end64.getUint32(0, true) !== SIG.end64) throw damaged("ZIP64 record missing");
      entries = u64(end64, 32);
      directorySize = u64(end64, 40);
      directoryOffset = u64(end64, 48);
    }
    return { entries, directorySize, directoryOffset };
  }
  throw new ArchiveError(because("archive-not-zip"));
}

/** Entries handled between pauses, so a long list doesn't hold up whatever else runs here. */
export const BREATHE_EVERY = 5_000;
export const breathe = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** Lists an archive's entries; nothing is inflated until an entry is read. */
export async function readZip(source: ByteSource, maxEntries: number = LIMITS.files): Promise<ZipListing> {
  const end = await findEnd(source);
  if (end.directorySize > MAX_DIRECTORY) throw damaged("central directory too large");
  const directory = await readExactly(source, end.directoryOffset, end.directorySize);
  const { listing, tops } = await list(source, directory, end.entries, maxEntries, false);
  // A ZIP of one hidden folder is that folder, chosen: what is in it was meant to come.
  return tops.size === 1 && [...tops][0]!.startsWith(".") ? (await list(source, directory, end.entries, maxEntries, true)).listing : listing;
}

/** `tops`: the first part of each path, "" for a file at the top. `chosen`: that part is a folder someone picked. */
async function list(source: ByteSource, directory: Uint8Array, entries: number, maxEntries: number, chosen: boolean): Promise<{ listing: ZipListing; tops: Set<string> }> {
  const v = view(directory);
  const listing: ZipListing = { files: [], refused: [], ignored: [], truncated: false };
  const hidden = new HiddenFolders(listing.ignored);
  const tops = new Set<string>();
  let at = 0;
  for (let index = 0; index < entries; index++) {
    if (index % BREATHE_EVERY === BREATHE_EVERY - 1) await breathe();
    if (at + 46 > directory.length || v.getUint32(at, true) !== SIG.central) throw damaged("central directory entry missing");
    const host = v.getUint16(at + 4, true) >> 8;
    const flags = v.getUint16(at + 8, true);
    const method = v.getUint16(at + 10, true);
    const crc = v.getUint32(at + 16, true);
    let compressed = v.getUint32(at + 20, true);
    let size = v.getUint32(at + 24, true);
    const nameLength = v.getUint16(at + 28, true);
    const extraLength = v.getUint16(at + 30, true);
    const commentLength = v.getUint16(at + 32, true);
    const external = v.getUint32(at + 38, true);
    let localOffset = v.getUint32(at + 42, true);
    const next = at + 46 + nameLength + extraLength + commentLength;
    if (next > directory.length) throw damaged("central directory entry cut short");
    const raw = directory.subarray(at + 46, at + 46 + nameLength);
    const extras = parseExtras(directory.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength));
    at = next;
    const zip64 = extras.get(0x0001);
    if (zip64) {
      // Present only for the fields that overflowed, in this order.
      const z = view(zip64);
      let p = 0;
      const take = () => {
        if (p + 8 > zip64.length) throw damaged("ZIP64 field cut short");
        const n = u64(z, p);
        p += 8;
        return n;
      };
      if (size === 0xffffffff) size = take();
      if (compressed === 0xffffffff) compressed = take();
      if (localOffset === 0xffffffff) localOffset = take();
    }
    const path = decodeName(raw, extras);
    if (path.endsWith("/")) continue;
    if (!isNoisePath(path)) {
      const [top, more] = path.replace(/^\/+/, "").split("/", 2);
      tops.add(more === undefined ? "" : top!);
      // Before the count: a hidden folder of thousands of files doesn't use up what an import may hold.
      if (hidden.leaves(path, chosen)) continue;
    }
    if (listing.files.length + listing.refused.length >= maxEntries) {
      listing.truncated = true;
      break;
    }
    if (isNoisePath(path)) listing.ignored.push({ path, why: "system file" });
    else if (host === HOST_UNIX && ((external >>> 16) & S_IFMT) === S_IFLNK) listing.refused.push({ path, reason: because("archive-link") });
    else if (flags & FLAG.encrypted) listing.refused.push({ path, reason: because("archive-encrypted") });
    else if (method !== 0 && method !== 8) listing.refused.push({ path, reason: because("archive-method", { method }) });
    else listing.files.push({ path, size, read: (limit) => readEntry(source, { method, crc, compressed, size, localOffset }, limit) });
  }
  return { listing, tops };
}

type EntryInfo = { method: number; crc: number; compressed: number; size: number; localOffset: number };

async function readEntry(source: ByteSource, entry: EntryInfo, limit: number): Promise<Uint8Array> {
  if (entry.size > limit) throw new ArchiveError(because("import-too-large"));
  const local = view(await readExactly(source, entry.localOffset, 30));
  if (local.getUint32(0, true) !== SIG.local) throw damaged("entry header missing");
  const dataStart = entry.localOffset + 30 + local.getUint16(26, true) + local.getUint16(28, true);
  if (dataStart + entry.compressed > source.size) throw damaged("entry runs past the end of the archive");
  let out: Uint8Array;
  if (entry.method === 0) {
    if (entry.compressed !== entry.size) throw damaged("stored entry's sizes differ");
    out = (await readExactly(source, dataStart, entry.size)).slice();
  } else {
    out = await inflateEntry(source, dataStart, entry);
  }
  if (crc32(out) !== entry.crc) throw damaged("checksum doesn't match");
  return out;
}

async function inflateEntry(source: ByteSource, dataStart: number, entry: EntryInfo): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let produced = 0;
  const inflater = new Inflate((data) => {
    produced += data.length;
    // Counted as bytes come out. The declared size is already within the caller's limit, so holding the entry to it
    // holds it to the limit too.
    if (produced > entry.size) throw damaged("more data than the archive declared");
    chunks.push(data);
  });
  try {
    if (entry.compressed === 0) inflater.push(new Uint8Array(0), true);
    for (let offset = 0; offset < entry.compressed; offset += READ_WINDOW) {
      const window = await readExactly(source, dataStart + offset, Math.min(READ_WINDOW, entry.compressed - offset));
      for (let i = 0; i < window.length; i += INFLATE_CHUNK) {
        inflater.push(window.subarray(i, i + INFLATE_CHUNK), offset + i + INFLATE_CHUNK >= entry.compressed);
      }
    }
  } catch (error) {
    if (error instanceof ArchiveError) throw error;
    throw damaged(`couldn't inflate: ${(error as Error).message}`);
  }
  if (produced !== entry.size) throw damaged("less data than the archive declared");
  const out = new Uint8Array(produced);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

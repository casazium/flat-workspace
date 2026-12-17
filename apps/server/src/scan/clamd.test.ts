import { createServer, type Server } from "node:net";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { clamd, CHUNK_BYTES, parseAddress, ScanError, verdictOf, type Scanner } from "./clamd.ts";
import { EICAR_SIGNATURE, eicar, fakeClamd, type FakeClamd } from "./fake-clamd.ts";

let fake: FakeClamd;
let scanner: Scanner;
const bytes = (n: number, fill = 0x61) => Buffer.alloc(n, fill);
const one = (b: Buffer) => Readable.from([b]);

beforeAll(async () => {
  fake = await fakeClamd();
  scanner = clamd({ host: fake.host, port: fake.port, timeoutMs: 2_000, connectMs: 1_000 });
});
afterEach(() => {
  fake.behaviour = { kind: "answer" };
  fake.files.length = 0;
  fake.chunks.largest = 0;
  fake.chunks.count = 0;
});
afterAll(async () => {
  await fake.close();
});

/** A port nothing listens on: bound, then closed. */
async function closedPort(): Promise<number> {
  const s: Server = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe("positive", () => {
  it("calls a plain file clean, and sends clamd all of it", async () => {
    expect(await scanner.scan(one(Buffer.from("hello, world")))).toEqual({ kind: "clean" });
    expect(fake.files.map((f) => f.toString())).toEqual(["hello, world"]);
  });

  it("names the signature of a file clamd finds malware in", async () => {
    expect(await scanner.scan(one(eicar()))).toEqual({ kind: "infected", signature: EICAR_SIGNATURE });
  });

  it("pings, and reads clamd's version line", async () => {
    expect(await scanner.ping()).toBe(true);
    expect(await scanner.version()).toMatch(/^ClamAV 1\.4\.3\/27490\//);
  });

  it("reads an address as host and port: a name, IPv4, or IPv6 in brackets", () => {
    expect(parseAddress("clamav:3310")).toEqual({ host: "clamav", port: 3310 });
    expect(parseAddress("10.0.0.5:1")).toEqual({ host: "10.0.0.5", port: 1 });
    expect(parseAddress("[::1]:65535")).toEqual({ host: "::1", port: 65535 });
  });

  it("reads clamd's answers", () => {
    expect(verdictOf("stream: OK")).toEqual({ kind: "clean" });
    expect(verdictOf("stream: Doc.Dropper.Agent-1 FOUND")).toEqual({ kind: "infected", signature: "Doc.Dropper.Agent-1" });
  });
});

describe("negative", () => {
  it("refuses with ScanError when clamd refuses a file over its limit, however soon it says so", async () => {
    fake.behaviour = { kind: "limit", limit: 100 };
    await expect(scanner.scan(Readable.from([bytes(80), bytes(80), bytes(80)]))).rejects.toThrow(/refused the file: INSTREAM size limit exceeded/);
    // Told at once: it stops sending, and says why, rather than failing on a write to a closed connection.
    fake.behaviour = { kind: "limit", limit: 10 };
    const before = fake.chunks.count;
    await expect(scanner.scan(one(bytes(5 * CHUNK_BYTES)))).rejects.toThrow(/refused the file: INSTREAM size limit exceeded/);
    expect(fake.chunks.count - before).toBeLessThan(5);
  });

  it("refuses an answer it doesn't understand, an error, and a signature it can't read", async () => {
    for (const text of ["stream: MAYBE", "", "lstat() failed. ERROR", "stream: bad name FOUND", "STREAM: OK"]) {
      fake.behaviour = { kind: "say", text };
      await expect(scanner.scan(one(bytes(10))), JSON.stringify(text)).rejects.toBeInstanceOf(ScanError);
    }
    expect(() => verdictOf(`stream: ${"x".repeat(201)} FOUND`)).toThrow(ScanError);
  });

  it("refuses when clamd closes without answering, never answers, or isn't there", async () => {
    fake.behaviour = { kind: "hang-up" };
    await expect(scanner.scan(one(bytes(10)))).rejects.toThrow("closed the connection without answering");
    fake.behaviour = { kind: "silent" };
    const slow = clamd({ host: fake.host, port: fake.port, timeoutMs: 200 });
    await expect(slow.scan(one(bytes(10)))).rejects.toThrow("didn't answer within 200 ms");
    const nobody = clamd({ host: "127.0.0.1", port: await closedPort(), timeoutMs: 1_000 });
    await expect(nobody.scan(one(bytes(10)))).rejects.toBeInstanceOf(ScanError);
    expect(await nobody.ping()).toBe(false);
    await expect(nobody.version()).rejects.toBeInstanceOf(ScanError);
  });

  it("refuses a version line that isn't clamd's, and a failed read of the file", async () => {
    fake.behaviour = { kind: "answer" };
    // A ping answered with something else is no.
    const other = createServer((s) => (s.resume(), s.end("HELLO\0")));
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r));
    try {
      const at = clamd({ host: "127.0.0.1", port: (other.address() as { port: number }).port, timeoutMs: 1_000 });
      expect(await at.ping()).toBe(false);
      await expect(at.version()).rejects.toThrow("answered VERSION");
    } finally {
      await new Promise<void>((r) => other.close(() => r()));
    }
    // A file that can't be read is the file's failure, passed on as it is, not the scanner's.
    const broken = new Readable({ read() { this.destroy(new Error("disk gone")); } });
    const error = await scanner.scan(broken).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ScanError);
    expect((error as Error).message).toBe("disk gone");
  });

  it("closes the file whatever happens, a connection refused included, so nothing stays open", async () => {
    const nobody = clamd({ host: "127.0.0.1", port: await closedPort(), timeoutMs: 1_000 });
    const unread = one(bytes(10));
    await expect(nobody.scan(unread)).rejects.toBeInstanceOf(ScanError);
    expect(unread.destroyed).toBe(true);
    fake.behaviour = { kind: "answer" };
    const read = one(bytes(10));
    await scanner.scan(read);
    expect(read.destroyed).toBe(true);
  });

  it("refuses addresses that aren't host:port", () => {
    for (const bad of ["clamav", "clamav:", ":3310", "clamav:0", "clamav:65536", "clamav:3310:1", "::1:3310", "a b:1", "http://clamav:3310", ""]) {
      expect(() => parseAddress(bad), bad).toThrow(RangeError);
    }
  });
});

describe("edge cases", () => {
  it("sends an empty file as no chunks, and calls it clean", async () => {
    expect(await scanner.scan(one(Buffer.alloc(0)))).toEqual({ kind: "clean" });
    expect([fake.files[0]!.length, fake.chunks.count]).toEqual([0, 0]);
  });

  it("cuts a file into chunks of at most CHUNK_BYTES, exactly at the size and one over, keeping every byte", async () => {
    for (const [size, count] of [
      [CHUNK_BYTES, 1],
      [CHUNK_BYTES + 1, 2],
    ] as const) {
      fake.chunks.count = 0;
      const file = Buffer.from(Array.from({ length: size }, (_, i) => i % 251));
      expect(await scanner.scan(one(file))).toEqual({ kind: "clean" });
      expect(fake.chunks.count).toBe(count);
      expect(fake.files.at(-1)!.equals(file)).toBe(true);
    }
    expect(fake.chunks.largest).toBe(CHUNK_BYTES);
  });

  it("sends a file of 25 MB, in pieces of any size and strings too, in order", async () => {
    const file = Buffer.alloc(25 * 1024 * 1024, 7);
    const pieces = [file.subarray(0, 3), file.subarray(3, 70_001), file.subarray(70_001)];
    const big = clamd({ host: fake.host, port: fake.port, timeoutMs: 20_000 });
    expect(await big.scan(Readable.from(pieces))).toEqual({ kind: "clean" });
    expect(fake.files.at(-1)!.length).toBe(file.length);
    expect(await big.scan(Readable.from(["ab", "c"]))).toEqual({ kind: "clean" });
    expect(fake.files.at(-1)!.toString()).toBe("abc");
  }, 30_000);

  it("finds EICAR split across chunks, and scans one connection a file, many at once", async () => {
    const small = clamd({ host: fake.host, port: fake.port, chunkBytes: 7 });
    expect((await small.scan(one(eicar()))).kind).toBe("infected");
    expect(fake.chunks.count).toBe(Math.ceil(eicar().length / 7));
    const all = await Promise.all(Array.from({ length: 12 }, (_, i) => scanner.scan(one(i % 3 === 0 ? eicar() : bytes(100 + i)))));
    expect(all.filter((v) => v.kind === "infected")).toHaveLength(4);
  });

  it("reads an answer with bytes after its NUL, or closed without a NUL, and refuses one that never ends", async () => {
    const raw = async (send: (socket: import("node:net").Socket) => void) => {
      const server = createServer((socket) => {
        socket.on("error", () => {});
        // Answers once the whole file is in: after the 0-length chunk.
        let got = Buffer.alloc(0);
        socket.on("data", (c: Buffer) => {
          got = Buffer.concat([got, c]);
          if (got.subarray(-4).equals(Buffer.alloc(4))) send(socket);
        });
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const at = clamd({ host: "127.0.0.1", port: (server.address() as { port: number }).port, timeoutMs: 1_000 });
      try {
        return await at.scan(one(bytes(10)));
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    };
    expect(await raw((s) => s.end("stream: OK\0trailing junk"))).toEqual({ kind: "clean" });
    expect(await raw((s) => s.end("stream: OK"))).toEqual({ kind: "clean" });
    await expect(raw((s) => s.write("x".repeat(5000)))).rejects.toThrow("answer is too long");
  });
});

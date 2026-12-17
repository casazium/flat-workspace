import { connect, type Socket } from "node:net";
import type { Readable } from "node:stream";

/**
 * Our own client for ClamAV's clamd (M7 PR 6c; decision 0097). clamd runs in a container of its own and is reached only
 * over its socket protocol, so no ClamAV code is linked or copied: GPL-2.0 stays outside this codebase.
 *
 * Commands are sent with the `z` prefix, so each answer ends with a NUL. A file is sent with INSTREAM: chunks, each
 * with its length as a 4-byte big-endian number, then a chunk of length 0.
 */

/** What clamd said of a file. */
export type Verdict = { readonly kind: "clean" } | { readonly kind: "infected"; readonly signature: string };

/** clamd couldn't check a file: unreachable, too slow, refused it, or answered something we don't understand. */
export class ScanError extends Error {
  override name = "ScanError";
}

export type Scanner = {
  /** Checks a file's bytes; refuses with ScanError rather than guess. */
  scan(file: Readable): Promise<Verdict>;
  /** Whether clamd answers. Never throws. */
  ping(): Promise<boolean>;
  /** clamd's version line, with its signatures' version and date. */
  version(): Promise<string>;
};

export type ClamdOptions = {
  host: string;
  port: number;
  /** How long a connection may take to open. */
  connectMs?: number;
  /** How long a whole command may take, from connecting to the answer. */
  timeoutMs?: number;
  /** The largest chunk sent at once. */
  chunkBytes?: number;
};

/** Long enough for a 25 MB file on a busy clamd, and for a scan held while clamd reloads its signatures. */
export const SCAN_TIMEOUT_MS = 120_000;
export const CONNECT_TIMEOUT_MS = 5_000;
export const CHUNK_BYTES = 64 * 1024;
/** The longest answer we read; clamd's are a line. */
const MAX_ANSWER = 4096;
/** A signature's name, as clamd gives it: printable ASCII without spaces, as "Win.Test.EICAR_HDB-1" is. */
const SIGNATURE = /^[\x21-\x7e]{1,200}$/;

/**
 * clamd's address, `host:port`, as CLAMD_ADDRESS gives it: a name or IPv4 address, or an IPv6 one in brackets.
 * Throws a RangeError for anything else.
 */
export function parseAddress(address: string): { host: string; port: number } {
  const match = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9.-]{1,253})):(\d{1,5})$/.exec(address);
  const port = match === null ? NaN : Number(match[3]);
  if (match === null || !(port >= 1 && port <= 65_535)) throw new RangeError(`CLAMD_ADDRESS must be host:port, not ${JSON.stringify(address)}`);
  return { host: match[1] ?? match[2]!, port };
}

/** Reads clamd's answer to one command: everything up to its NUL, or up to the end if it closes first. */
function answer(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = Buffer.alloc(0);
    const done = (error: Error | null) => {
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
      socket.off("error", onError);
      if (error !== null) reject(error);
      else resolve(got.toString("latin1").replace(/\0[\s\S]*$/, "").trim());
    };
    const onData = (chunk: Buffer) => {
      got = Buffer.concat([got, chunk]);
      if (got.includes(0)) done(null);
      else if (got.length > MAX_ANSWER) done(new ScanError("clamd's answer is too long"));
    };
    const onEnd = () => done(got.length === 0 ? new ScanError("clamd closed the connection without answering") : null);
    const onError = (error: Error) => done(got.includes(0) ? null : new ScanError(`clamd: ${error.message}`));
    socket.on("data", onData);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    socket.on("error", onError);
  });
}

/** What clamd's answer to INSTREAM means. */
export function verdictOf(said: string): Verdict {
  if (said === "stream: OK") return { kind: "clean" };
  const found = /^stream: (.+) FOUND$/.exec(said);
  if (found !== null) {
    if (!SIGNATURE.test(found[1]!)) throw new ScanError("clamd named a signature we can't read");
    return { kind: "infected", signature: found[1]! };
  }
  if (said.endsWith("ERROR")) throw new ScanError(`clamd refused the file: ${said.slice(0, 200)}`);
  throw new ScanError(`clamd answered something unexpected: ${JSON.stringify(said.slice(0, 200))}`);
}

/** Writes, waiting for the socket to drain when it asks to. */
function write(socket: Socket, bytes: Uint8Array): Promise<void> {
  if (socket.write(bytes)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onDrain = () => (socket.off("close", onClose), resolve());
    const onClose = () => (socket.off("drain", onDrain), reject(new ScanError("clamd closed the connection")));
    socket.once("drain", onDrain);
    socket.once("close", onClose);
  });
}

function frame(length: number): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(length);
  return head;
}

/** A file's read error, kept apart from the socket's so it isn't taken for the scanner failing. */
class ReadFailed extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super("the file couldn't be read");
    this.cause = cause;
  }
}

async function* readable(file: Readable): AsyncGenerator<Buffer> {
  const pieces = (file as AsyncIterable<Buffer | string>)[Symbol.asyncIterator]();
  for (;;) {
    let next: IteratorResult<Buffer | string>;
    try {
      next = await pieces.next();
    } catch (error) {
      throw new ReadFailed(error);
    }
    if (next.done === true) return;
    yield typeof next.value === "string" ? Buffer.from(next.value) : next.value;
  }
}

/** A scanner reached over TCP at `host:port`. */
export function clamd({ host, port, connectMs = CONNECT_TIMEOUT_MS, timeoutMs = SCAN_TIMEOUT_MS, chunkBytes = CHUNK_BYTES }: ClamdOptions): Scanner {
  /** Opens a connection, runs `talk` on it, and closes it, within the time allowed. */
  const session = <T>(talk: (socket: Socket, said: Promise<string>) => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const socket = connect({ host, port });
      socket.setNoDelay(true);
      let settled = false;
      const finish = (error: unknown, value?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(opening);
        clearTimeout(whole);
        socket.destroy();
        if (error === null) resolve(value as T);
        // The file couldn't be read: that's ours, not the scanner's, and is passed on as it is.
        else if (error instanceof ReadFailed) reject(error.cause);
        else reject(error instanceof ScanError ? error : new ScanError(`clamd: ${(error as Error).message}`));
      };
      const opening = setTimeout(() => finish(new ScanError(`clamd didn't accept a connection within ${connectMs} ms`)), connectMs);
      const whole = setTimeout(() => finish(new ScanError(`clamd didn't answer within ${timeoutMs} ms`)), timeoutMs);
      socket.once("error", (error) => finish(error));
      socket.once("connect", () => {
        clearTimeout(opening);
        // Listening from the start: clamd may answer, and close, before it has read everything we send.
        const said = answer(socket);
        said.catch(() => {});
        talk(socket, said).then(
          (value) => finish(null, value),
          (error: unknown) => finish(error),
        );
      });
    });

  const command = (name: string) =>
    session(async (socket, said) => {
      await write(socket, Buffer.from(`z${name}\0`, "latin1"));
      return said;
    });

  return {
    // The file is closed whatever happens, read or not: a connection refused leaves it unread.
    scan: (file) =>
      session(async (socket, said) => {
        // clamd's answer can arrive while we're still sending, as when the file passes its size limit: stop then.
        let early = false;
        void said.then(
          () => (early = true),
          () => (early = true),
        );
        await write(socket, Buffer.from("zINSTREAM\0", "latin1"));
        try {
          for await (const piece of readable(file)) {
            const bytes = piece;
            for (let at = 0; at < bytes.length && !early; at += chunkBytes) {
              const chunk = bytes.subarray(at, at + chunkBytes);
              await write(socket, Buffer.concat([frame(chunk.length), chunk]));
            }
            if (early) break;
          }
          if (!early) await write(socket, frame(0));
        } catch (error) {
          // A write refused because clamd answered and closed: its answer says why.
          if (!early) throw error;
        }
        return verdictOf(await said);
      }).finally(() => file.destroy()),
    ping: () => command("PING").then((said) => said === "PONG", () => false),
    version: () =>
      command("VERSION").then((said) => {
        if (!/^ClamAV [\x20-\x7e]{1,200}$/.test(said)) throw new ScanError(`clamd answered VERSION with ${JSON.stringify(said.slice(0, 200))}`);
        return said;
      }),
  };
}

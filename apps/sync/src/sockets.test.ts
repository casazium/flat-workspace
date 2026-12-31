import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import { findPackageJSON } from "node:module";
import type { Socket } from "node:net";
import { dirname, join, sep } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { testDatabase } from "@workspace/db/testing";
import { DEV_SECRET } from "@workspace/tokens";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PageSocket } from "./client.ts";
import { addParagraph, newPage, sleep, storedText, token, until } from "./harness.ts";
import { startPageServer, type PageServer } from "./server.ts";

/**
 * The page service's WebSockets run on the ws in the lockfile, not on the copy built into crossws (decision 0195), and
 * a peer that hasn't signed in can't make them keep its data. Frames are written by hand, as no client would send them.
 */
const db = await testDatabase();
afterAll(() => db.drop());

let server: PageServer;
let open: Socket[] = [];
let logged: { mock: { calls: unknown[][] } };
beforeEach(async () => {
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
  server = await startPageServer({ address: "127.0.0.1", pool: db.pool, tokenSecret: DEV_SECRET, access: () => "edit" });
});
afterEach(async () => {
  for (const socket of open.splice(0)) socket.destroy();
  await server.stop(200);
  vi.restoreAllMocks();
});

const [CONTINUED, TEXT, BINARY, CLOSE, PING, PONG] = [0, 1, 2, 8, 9, 10];
/** One short frame, masked with zeros as a client's must be masked. */
const frame = (kind: number, payload: Uint8Array, last = true) => Buffer.concat([Buffer.from([(last ? 0x80 : 0) | kind, 0x80 | payload.length, 0, 0, 0, 0]), payload]);

/** An upgraded connection that has said nothing yet. */
function connect(headers: Record<string, string> = {}): Promise<{ socket: Socket; answer: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port: server.port, headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": randomBytes(16).toString("base64"), "Sec-WebSocket-Version": "13", ...headers } });
    request.on("error", reject);
    request.on("upgrade", (response, stream) => {
      const socket = stream as Socket;
      socket.on("error", () => {});
      open.push(socket);
      resolve({ socket, answer: response.headers });
    });
    request.end();
  });
}

/** What a connection has been sent, as it comes. */
function received(socket: Socket): () => Buffer {
  const parts: Buffer[] = [];
  socket.on("data", (part: Buffer) => parts.push(part));
  return () => Buffer.concat(parts);
}

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;
/** MiB this process holds on to, buffers included. */
function held(): number {
  collect();
  const { arrayBuffers, heapUsed } = process.memoryUsage();
  return (arrayBuffers + heapUsed) / 2 ** 20;
}

/** Far more than the server needs in these tests, and well under what it held with the older copy (42 and 60). */
const LITTLE = 30;

/** A page still opens, and saves what is written. */
async function works(): Promise<void> {
  const id = await newPage(db.pool);
  const client = new PageSocket(server.url);
  try {
    const page = client.open(id, token("alice"));
    await until(() => page.status === "open", "the page to open");
    addParagraph(page.doc, "still here");
    await until(async () => (await storedText(db.pool, id)).includes("still here"), "the edit to be saved");
  } finally {
    client.destroy();
  }
}

/** A package's folder, as another package's code finds it. */
const folder = (name: string, from: string) => realpathSync(dirname(findPackageJSON(name, from)!));
const crossws = folder("crossws", join(folder("@hocuspocus/server", import.meta.url), "package.json"));

describe("positive", () => {
  it("the ws that Hocuspocus's crossws finds is 8.23.2 or later", () => {
    const ws = JSON.parse(readFileSync(join(folder("ws", join(crossws, "package.json")), "package.json"), "utf8")) as { version: string };
    const [major, minor, patch] = ws.version.split(".").map(Number) as [number, number, number];
    expect(major * 1e6 + minor * 1e3 + patch).toBeGreaterThanOrEqual(8_023_002);
  });

  it("a ping is answered with what it said, and a page opens and saves", async () => {
    const { socket } = await connect();
    const got = received(socket);
    socket.write(frame(PING, Buffer.from("hello")));
    await until(() => got().length > 0, "the pong");
    expect(got()).toEqual(Buffer.concat([Buffer.from([0x80 | PONG, 5]), Buffer.from("hello")]));
    await works();
  });
});

describe("negative", () => {
  it("nothing in crossws loads its own copy of ws", () => {
    const dist = join(crossws, "dist");
    const files = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".mjs") && !f.split(sep).includes("libs"));
    expect(files).toContain(join("adapters", "node.mjs"));
    expect(files.filter((f) => /libs\/ws/.test(readFileSync(join(dist, f), "utf8")))).toEqual([]);
  });

  it("a peer that pings and never reads isn't kept answers for", async () => {
    const { socket } = await connect();
    socket.pause();
    await sleep(50);
    const before = held();
    const pings = Buffer.concat(new Array<Buffer>(500).fill(frame(PING, Buffer.alloc(125))));
    for (let i = 0; i < 200; i++) {
      socket.write(pings);
      if (i % 10 === 9) await sleep(2);
    }
    await sleep(500);
    // Sent from this same process: what the peer itself still waits to send isn't the server's.
    expect(held() - before - socket.writableLength / 2 ** 20).toBeLessThan(LITTLE);
    await until(() => socket.destroyed, "the server to hang up");
    await works();
  }, 30_000);

  it("a message that never ends keeps only its own bytes, not what came with them", async () => {
    const { socket } = await connect();
    socket.resume();
    const before = held();
    const pongs = new Array<Buffer>(500).fill(frame(PONG, Buffer.alloc(125)));
    for (let i = 0; i < 1_000; i++) {
      const sent = socket.write(Buffer.concat([frame(i === 0 ? BINARY : CONTINUED, Buffer.from("a"), false), ...pongs]));
      if (!sent) await new Promise((resolve) => socket.once("drain", resolve));
    }
    await until(() => socket.writableLength === 0, "all of it to be sent");
    await sleep(300);
    expect(socket.destroyed).toBe(false);
    expect(held() - before).toBeLessThan(LITTLE);
    await works();
  }, 30_000);

  it("text that isn't UTF-8 closes that connection, and no other", async () => {
    const { socket } = await connect();
    const got = received(socket);
    socket.write(frame(TEXT, Buffer.from([0xf8])));
    await until(() => got().length >= 4, "the close");
    expect([got()[0], got().readUInt16BE(2)]).toEqual([0x80 | CLOSE, 1007]);
    expect(logged.mock.calls.flat().map(String).join("\n")).toContain("invalid UTF-8");
    await works();
  });
});

describe("edge cases", () => {
  it("compression isn't agreed to, though a client asks for it", async () => {
    const { answer } = await connect({ "Sec-WebSocket-Extensions": "permessage-deflate" });
    expect(answer["sec-websocket-extensions"]).toBeUndefined();
  });

  it("pings of no bytes and of the most a ping may hold are answered in order", async () => {
    const { socket } = await connect();
    const got = received(socket);
    const most = Buffer.alloc(125, 7);
    socket.write(Buffer.concat([frame(PING, Buffer.alloc(0)), frame(PING, most)]));
    await until(() => got().length >= 129, "both pongs");
    expect(got()).toEqual(Buffer.concat([Buffer.from([0x80 | PONG, 0, 0x80 | PONG, 125]), most]));
  });

  it("a peer that pings often and reads the answers stays connected", async () => {
    const { socket } = await connect();
    const got = received(socket);
    // More than the 60 answers that may wait to be sent.
    for (let i = 1; i <= 100; i++) {
      socket.write(frame(PING, Buffer.from("x")));
      while (got().length < i * 3) await sleep(1);
    }
    expect(got()).toEqual(Buffer.concat(new Array<Buffer>(100).fill(Buffer.from([0x80 | PONG, 1, 0x78]))));
    expect(socket.destroyed).toBe(false);
  });

  it("a frame in two halves, and a peer that goes away in the middle of one, leave the server working", async () => {
    const { socket } = await connect();
    const got = received(socket);
    const ping = frame(PING, Buffer.from("half"));
    socket.write(ping.subarray(0, 4));
    await sleep(30);
    expect(got()).toHaveLength(0);
    socket.write(ping.subarray(4));
    await until(() => got().length > 0, "the pong");
    expect(got().subarray(2).toString()).toBe("half");
    socket.write(ping.subarray(0, 4));
    socket.destroy();
    await works();
  });
});

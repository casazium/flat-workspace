import { createServer, type Server, type Socket } from "node:net";

/**
 * A stand-in for clamd in tests (M7 PR 6c), written from clamd's documented protocol: it takes `zPING`, `zVERSION` and
 * `zINSTREAM`, and decides what to say of a file with `decide`. Tests run without ClamAV; the `scanner` CI job checks
 * our client against the real one.
 */

/** How the stand-in behaves toward a file. */
export type FakeBehaviour =
  /** Answers as clamd would: `decide` gives "OK" or a signature's name. */
  | { kind: "answer" }
  /** Answers this text as is, NUL added. */
  | { kind: "say"; text: string }
  /** Never answers. */
  | { kind: "silent" }
  /** Closes the connection without answering. */
  | { kind: "hang-up" }
  /** Refuses a file past `limit` bytes as clamd does, answering at once and closing. */
  | { kind: "limit"; limit: number };

export type FakeClamd = {
  readonly host: string;
  readonly port: number;
  /** Every file it was sent, whole. */
  readonly files: Buffer[];
  /** The largest chunk it was sent, and how many chunks in all. */
  readonly chunks: { largest: number; count: number };
  behaviour: FakeBehaviour;
  /** What it says of a file under "answer": null for clean, or a signature's name. */
  decide: (file: Buffer) => string | null;
  close(): Promise<void>;
};

/** The EICAR test file, built from pieces so no file in the repo is one (antivirus on a laptop would remove it). */
export function eicar(): Buffer {
  const parts = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!", "$H+H*"];
  return Buffer.from(parts.join(""), "latin1");
}

export const EICAR_SIGNATURE = "Win.Test.EICAR_HDB-1";

function serve(fake: FakeClamd, socket: Socket): void {
  let got = Buffer.alloc(0);
  let command: string | null = null;
  let file: Buffer[] = [];
  let size = 0;
  socket.on("error", () => {});
  const reply = (text: string) => socket.end(`${text}\0`, "latin1");
  socket.on("data", (chunk: Buffer) => {
    got = Buffer.concat([got, chunk]);
    if (command === null) {
      const end = got.indexOf(0);
      if (end < 0) return;
      command = got.subarray(0, end).toString("latin1");
      got = got.subarray(end + 1);
      if (command === "zPING") return reply("PONG");
      if (command === "zVERSION") return reply("ClamAV 1.4.3/27490/Thu Dec 17 09:00:00 2026");
      if (command !== "zINSTREAM") return reply("UNKNOWN COMMAND");
    }
    while (got.length >= 4) {
      const length = got.readUInt32BE(0);
      if (length === 0) {
        const whole = Buffer.concat(file);
        fake.files.push(whole);
        got = Buffer.alloc(0);
        const b = fake.behaviour;
        if (b.kind === "silent") return;
        if (b.kind === "hang-up") return void socket.destroy();
        if (b.kind === "say") return reply(b.text);
        const signature = fake.decide(whole);
        return reply(signature === null ? "stream: OK" : `stream: ${signature} FOUND`);
      }
      if (got.length < 4 + length) return;
      file.push(got.subarray(4, 4 + length));
      fake.chunks.largest = Math.max(fake.chunks.largest, length);
      fake.chunks.count++;
      size += length;
      got = got.subarray(4 + length);
      const b = fake.behaviour;
      if (b.kind === "limit" && size > b.limit) {
        file = [];
        return reply("INSTREAM size limit exceeded. ERROR");
      }
    }
  });
}

/**
 * Starts a stand-in on a free port of 127.0.0.1. By default it finds EICAR and nothing else, and only a file that is
 * EICAR whole, as clamd's signature for it is a hash of the whole file.
 */
export async function fakeClamd(): Promise<FakeClamd> {
  const sockets = new Set<Socket>();
  const server: Server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const fake: FakeClamd = {
    host: "127.0.0.1",
    port: address.port,
    files: [],
    chunks: { largest: 0, count: 0 },
    behaviour: { kind: "answer" },
    decide: (file) => (file.equals(eicar()) ? EICAR_SIGNATURE : null),
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    serve(fake, socket);
  });
  return fake;
}

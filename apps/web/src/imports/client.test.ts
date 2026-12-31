import { describe, expect, it } from "vitest";
import { createImports, ImportError, OPEN_STATES, PIECE_BYTES, uploadFiles, type Imports } from "./client.ts";

/** The import screen's client and its resumable upload (M4 PR 3; decision 0062). */

type Sent = { method: string; url: string; headers: Record<string, string>; body: unknown };
function server(answer: (sent: Sent) => { status: number; body?: unknown } | Error) {
  const sent: Sent[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const s: Sent = { method: init.method!, url, headers: init.headers as Record<string, string>, body: init.body };
    sent.push(s);
    const a = answer(s);
    if (a instanceof Error) throw a;
    return new Response(a.body === undefined ? "not json" : JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { sent, fetcher };
}

/** A server holding each file's bytes, answering pieces as apps/server does. */
function store(options: { failFirst?: number; failWith?: () => ImportError; held?: Record<string, number> } = {}) {
  const held = new Map<string, number>(Object.entries(options.held ?? {}));
  const calls: { path: string; offset: number; size: number; bytes: number }[] = [];
  let failures = options.failFirst ?? 0;
  const imports: Pick<Imports, "piece"> = {
    piece: async (_id, path, offset, size, piece) => {
      calls.push({ path, offset, size, bytes: piece.size });
      if (failures > 0) {
        failures--;
        throw options.failWith?.() ?? new ImportError(0, "Can't reach the server.");
      }
      const now = held.get(path) ?? 0;
      if (offset !== now) throw new ImportError(409, "out of order", now);
      held.set(path, now + piece.size);
      return now + piece.size;
    },
  };
  return { imports, calls, held };
}
const blob = (n: number) => new Blob([new Uint8Array(n)]);
const noWait = async () => {};

describe("positive", () => {
  it("sends the workspace and JSON to each route, and reads the answers", async () => {
    const { sent, fetcher } = server((s) => ({ status: 200, body: s.url === "/api/imports" && s.method === "GET" ? { imports: [{ id: "j_1" }] } : { id: "j_1" } }));
    const imports = createImports(fetcher, () => "w_1");
    expect(await imports.list()).toEqual([{ id: "j_1" }]);
    await imports.get("j_1");
    await imports.create({ destination: "page", parentId: "p_1", sourceKey: "Export" });
    await imports.read("j_1");
    await imports.start("j_1", { d1: { title: 0, columns: { 1: "number-comma" } } });
    await imports.cancel("j_1");
    await imports.lookBack("j_1");
    await imports.takeBack("j_1");
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual([
      "GET /api/imports",
      "GET /api/imports/j_1",
      "POST /api/imports",
      "POST /api/imports/j_1/read",
      "POST /api/imports/j_1/start",
      "POST /api/imports/j_1/cancel",
      "GET /api/imports/j_1/back",
      "POST /api/imports/j_1/back",
    ]);
    expect(sent.at(-1)!.body).toBe("{}");
    expect(sent.every((s) => s.headers["x-workspace-id"] === "w_1")).toBe(true);
    expect(JSON.parse(sent[2]!.body as string)).toEqual({ destination: "page", parentId: "p_1", sourceKey: "Export" });
    expect(JSON.parse(sent[4]!.body as string)).toEqual({ databases: { d1: { title: 0, columns: { 1: "number-comma" } } } });
    expect(sent[4]!.headers["content-type"]).toBe("application/json");
  });

  it("sends a piece as bytes, with its place in the file", async () => {
    const { sent, fetcher } = server(() => ({ status: 200, body: { received: 3 } }));
    const imports = createImports(fetcher, () => "w_1");
    expect(await imports.piece("j_1", "Team/a b.md", 0, 10, blob(3))).toBe(3);
    expect(sent[0]!.url).toBe("/api/imports/j_1/files?path=Team%2Fa+b.md&offset=0&size=10");
    expect(sent[0]!.headers["content-type"]).toBe("application/octet-stream");
    expect(sent[0]!.body).toBeInstanceOf(Blob);
  });

  it("uploads every file in pieces, reporting what the server holds", async () => {
    const { imports, calls, held } = store();
    const progress: [number, number][] = [];
    await uploadFiles(imports, "j_1", [{ path: "a", file: blob(10) }, { path: "b", file: blob(4) }], { pieceBytes: 4, onProgress: (s, t) => progress.push([s, t]) });
    expect(calls.map((c) => `${c.path}@${c.offset}+${c.bytes}`)).toEqual(["a@0+4", "a@4+4", "a@8+2", "b@0+4"]);
    expect(progress).toEqual([
      [4, 14],
      [8, 14],
      [10, 14],
      [14, 14],
    ]);
    expect(Object.fromEntries(held)).toEqual({ a: 10, b: 4 });
  });

  it("carries on where the server holds a file, after a closed tab or a lost answer", async () => {
    const { imports, calls } = store({ held: { a: 6, b: 4 } });
    await uploadFiles(imports, "j_1", [{ path: "a", file: blob(10) }, { path: "b", file: blob(4) }], { pieceBytes: 4 });
    // Each file starts from 0, hears where the server is, and sends only the rest.
    expect(calls.map((c) => `${c.path}@${c.offset}`)).toEqual(["a@0", "a@6", "b@0"]);
  });

  it("retries a dropped connection and a busy server, waiting longer each time", async () => {
    const waits: number[] = [];
    const { imports, held } = store({ failFirst: 3 });
    await uploadFiles(imports, "j_1", [{ path: "a", file: blob(5) }], { pieceBytes: 8, wait: async (ms) => void waits.push(ms) });
    expect(waits).toEqual([500, 1000, 2000]);
    expect(held.get("a")).toBe(5);
    const busy = store({ failFirst: 1, failWith: () => new ImportError(503, "busy") });
    await uploadFiles(busy.imports, "j_1", [{ path: "a", file: blob(5) }], { wait: noWait });
    expect(busy.held.get("a")).toBe(5);
    // A 500 is the first status retried as the server's problem; a 499 isn't.
    const broken = store({ failFirst: 1, failWith: () => new ImportError(500, "server error") });
    await uploadFiles(broken.imports, "j_1", [{ path: "a", file: blob(5) }], { wait: noWait });
    expect(broken.held.get("a")).toBe(5);
    const client = store({ failFirst: 1, failWith: () => new ImportError(499, "closed") });
    await expect(uploadFiles(client.imports, "j_1", [{ path: "a", file: blob(5) }], { wait: noWait })).rejects.toThrow("closed");
    const arriving = store({ failFirst: 1, failWith: () => new ImportError(409, "a piece of this file is already arriving; send the next when it's done") });
    await uploadFiles(arriving.imports, "j_1", [{ path: "a", file: blob(5) }], { wait: noWait });
    expect(arriving.held.get("a")).toBe(5);
  });

  it("lists the states in which a job is open", () => {
    expect(OPEN_STATES).toEqual(["uploading", "reading", "ready", "writing"]);
    expect(PIECE_BYTES).toBe(8 * 1024 * 1024);
  });
});

describe("negative", () => {
  it("takes an answer cut off on the way for no answer", async () => {
    const { fetcher } = server(() => ({ status: 200 }));
    const error = await createImports(fetcher).get("j_1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportError);
    expect(error).toMatchObject({ status: 0, message: "Can't reach the server." });
  });

  it("throws the server's reason with its status", async () => {
    const { fetcher } = server(() => ({ status: 409, body: { error: "another import is open in this workspace; finish or cancel it first" } }));
    const error = await createImports(fetcher).create({ destination: "top", sourceKey: "x" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportError);
    expect(error).toMatchObject({ status: 409, message: "another import is open in this workspace; finish or cancel it first", received: null });
  });

  it("names the status when the answer has no reason, and the network when there's no answer", async () => {
    expect(await createImports(server(() => ({ status: 502 })).fetcher).list().catch((e: unknown) => e)).toMatchObject({ status: 502, message: "the server answered 502" });
    expect(await createImports(server(() => ({ status: 401, body: { message: "Sign in" } })).fetcher).list().catch((e: unknown) => e)).toMatchObject({ status: 401, message: "Sign in" });
    expect(await createImports(server(() => new TypeError("offline")).fetcher).list().catch((e: unknown) => e)).toMatchObject({ status: 0, message: "Can't reach the server." });
  });

  it("stops at once on a refusal the server won't change its mind about", async () => {
    for (const refusal of [new ImportError(413, "the workspace's storage is full"), new ImportError(404, "import not found"), new ImportError(409, "this import isn't taking files any more")]) {
      const waits: number[] = [];
      const { imports, calls } = store({ failFirst: 1, failWith: () => refusal });
      await expect(uploadFiles(imports, "j_1", [{ path: "a", file: blob(5) }], { wait: async (ms) => void waits.push(ms) })).rejects.toBe(refusal);
      expect(calls).toHaveLength(1);
      expect(waits).toEqual([]);
    }
  });

  it("gives up after a few retries", async () => {
    const { imports, calls } = store({ failFirst: 99 });
    await expect(uploadFiles(imports, "j_1", [{ path: "a", file: blob(5) }], { wait: noWait })).rejects.toMatchObject({ status: 0 });
    expect(calls).toHaveLength(5);
  });

  it("doesn't go round in circles when the server names the place a piece was sent from", async () => {
    const imports: Pick<Imports, "piece"> = { piece: async () => Promise.reject(new ImportError(409, "out of order", 0)) };
    await expect(uploadFiles(imports, "j_1", [{ path: "a", file: blob(5) }], { wait: noWait })).rejects.toMatchObject({ received: 0 });
  });

  it("refuses a place past the end of the file", async () => {
    const imports: Pick<Imports, "piece"> = { piece: async () => Promise.reject(new ImportError(409, "out of order", 99)) };
    await expect(uploadFiles(imports, "j_1", [{ path: "a", file: blob(5) }], { wait: noWait })).rejects.toMatchObject({ received: 99 });
  });

  it("stops when cancelled, before the next piece", async () => {
    const abort = new AbortController();
    const { imports, calls } = store();
    await expect(uploadFiles(imports, "j_1", [{ path: "a", file: blob(10) }], { pieceBytes: 4, signal: abort.signal, onProgress: () => abort.abort(new Error("cancelled")) })).rejects.toThrow("cancelled");
    expect(calls).toHaveLength(1);
  });
});

describe("edge cases", () => {
  it("sends an empty file as one empty piece, and nothing for no files", async () => {
    const { imports, calls, held } = store();
    await uploadFiles(imports, "j_1", [{ path: "empty", file: blob(0) }]);
    expect(calls).toEqual([{ path: "empty", offset: 0, size: 0, bytes: 0 }]);
    expect(held.get("empty")).toBe(0);
    const none = store();
    await uploadFiles(none.imports, "j_1", []);
    expect(none.calls).toEqual([]);
  });

  it("sends a file of exactly one piece once, and one byte over in two", async () => {
    const one = store();
    await uploadFiles(one.imports, "j_1", [{ path: "a", file: blob(4) }], { pieceBytes: 4 });
    expect(one.calls.map((c) => c.bytes)).toEqual([4]);
    const over = store();
    await uploadFiles(over.imports, "j_1", [{ path: "a", file: blob(5) }], { pieceBytes: 4 });
    expect(over.calls.map((c) => c.bytes)).toEqual([4, 1]);
  });

  it("skips a file the server already holds whole", async () => {
    const { imports, calls } = store({ held: { a: 5 } });
    await uploadFiles(imports, "j_1", [{ path: "a", file: blob(5) }]);
    expect(calls).toHaveLength(1);
  });

  it("starts a file again when the server holds less than was sent, as after a failed piece was cut back", async () => {
    let answered = false;
    const offsets: number[] = [];
    const imports: Pick<Imports, "piece"> = {
      piece: async (_id, _path, offset, _size, piece) => {
        offsets.push(offset);
        if (offset === 4 && !answered) {
          answered = true;
          throw new ImportError(409, "out of order", 2);
        }
        return offset + piece.size;
      },
    };
    await uploadFiles(imports, "j_1", [{ path: "a", file: blob(8) }], { pieceBytes: 4 });
    expect(offsets).toEqual([0, 4, 2, 6]);
  });

  it("resets the retry count after a piece goes through", async () => {
    let n = 0;
    const imports: Pick<Imports, "piece"> = {
      // Every other call fails: never four in a row, so the upload finishes.
      piece: async (_id, _path, offset, _size, piece) => (n++ % 2 === 0 ? Promise.reject(new ImportError(0, "x")) : offset + piece.size),
    };
    await uploadFiles(imports, "j_1", [{ path: "a", file: blob(40) }], { pieceBytes: 4, wait: noWait });
    expect(n).toBe(20);
  });

  it("encodes a job id and Unicode paths", async () => {
    const { sent, fetcher } = server(() => ({ status: 200, body: { received: 1 } }));
    await createImports(fetcher).piece("j_a/b", "日本/ü.md", 0, 1, blob(1));
    expect(sent[0]!.url).toBe(`/api/imports/j_a%2Fb/files?path=${encodeURIComponent("日本/ü.md")}&offset=0&size=1`);
    expect(sent[0]!.headers["x-workspace-id"]).toBeUndefined();
  });
});

describe("positive", () => {
  it("saves the choices made so far (decision 0198)", async () => {
    const draft = { databases: { d1: { title: 0, columns: ["text"] } }, beside: ["a.md"] };
    const { sent, fetcher } = server(() => ({ status: 200, body: { draft } }));
    expect(await createImports(fetcher, () => "w_1").choose("j/1", { d1: { columns: { 0: "text" } } }, ["a.md"])).toEqual(draft);
    expect(sent.map((s) => [s.method, s.url, JSON.parse(s.body as string)])).toEqual([["PUT", "/api/imports/j%2F1/choices", { databases: { d1: { columns: { 0: "text" } } }, beside: ["a.md"] }]]);
  });
});

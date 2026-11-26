import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { PageSocket } from "./client.ts";
import { addParagraph, bodyText, newPage, storedText, token, until } from "./harness.ts";
import { testDatabase } from "@workspace/db/testing";
import { logLength } from "./store.ts";

const db = await testDatabase();
const pool = db.pool;
const children: ChildProcess[] = [];
const sockets: PageSocket[] = [];
const BIN = fileURLToPath(new URL("./crash/bin.ts", import.meta.url));

afterAll(() => db.drop());
afterEach(() => {
  for (const s of sockets.splice(0)) s.destroy();
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

/** Start a page server in its own process and wait until it listens. */
function boot(port: number, env: Record<string, string> = {}): Promise<ChildProcess> {
  const child = spawn(process.execPath, [BIN], { env: { ...process.env, DATABASE_URL: db.url, PORT: String(port), ...env }, stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    child.once("exit", (code) => reject(new Error(`server exited early (${code})`)));
    child.stdout!.on("data", (d: Buffer) => {
      if (d.toString().includes("listening")) resolve(child);
    });
  });
}

const kill9 = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    child.removeAllListeners("exit");
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });

function client(port: number, id: string, user = "alice") {
  const s = new PageSocket(`ws://127.0.0.1:${port}`);
  sockets.push(s);
  return s.open(id, token(user));
}

describe("crash recovery (SIGKILL)", () => {
  describe("positive", () => {
    it("keeps every committed edit, without any compaction having run", async () => {
      const port = await freePort();
      const id = await newPage(pool);
      const first = await boot(port);
      const a = client(port, id);
      await until(() => a.status === "open", "open");
      for (let i = 0; i < 5; i++) {
        addParagraph(a.doc, `committed-${i}`);
        await until(() => a.saved, "save");
      }
      expect(await logLength(pool, id)).toBeGreaterThan(0);
      await kill9(first);
      await boot(port + 0);
      const b = client(port, id, "bob");
      await until(() => b.status === "open", "open after restart", 15_000);
      for (let i = 0; i < 5; i++) expect(bodyText(b.doc)).toContain(`committed-${i}"`);
    }, 40_000);
  });

  describe("negative", () => {
    it("recovers an edit the server applied but never wrote, from the client that made it", async () => {
      const port = await freePort();
      const id = await newPage(pool);
      const first = await boot(port, { HOLD_WRITES: "1" });
      const a = client(port, id);
      const watcher = client(port, id, "bob");
      await until(() => a.status === "open" && watcher.status === "open", "open");
      addParagraph(a.doc, "unwritten");
      await until(() => bodyText(watcher.doc).includes("unwritten"), "the broadcast");
      expect(a.saved).toBe(false);
      await kill9(first);
      expect(await storedText(pool, id)).not.toContain("unwritten");
      await boot(port);
      await until(() => a.saved, "the client to re-send and save", 20_000);
      expect(await storedText(pool, id)).toContain("unwritten");
    }, 40_000);
  });

  describe("edge cases", () => {
    it("recovers unwritten edits plus edits typed while the server was down", async () => {
      const port = await freePort();
      const id = await newPage(pool);
      const first = await boot(port, { HOLD_WRITES: "1" });
      const a = client(port, id);
      await until(() => a.status === "open", "open");
      addParagraph(a.doc, "before-crash");
      await until(() => !a.provider.hasUnsyncedChanges, "the server to receive it");
      await kill9(first);
      addParagraph(a.doc, "while-down-1");
      addParagraph(a.doc, "while-down-2");
      await boot(port);
      await until(() => a.saved, "everything to save", 20_000);
      const text = await storedText(pool, id);
      for (const e of ["before-crash", "while-down-1", "while-down-2"]) expect(text).toContain(e);
    }, 40_000);

    it("a restart with nothing to recover leaves the page unchanged", async () => {
      const port = await freePort();
      const id = await newPage(pool);
      const before = await storedText(pool, id);
      const first = await boot(port);
      const a = client(port, id);
      await until(() => a.status === "open", "open");
      await kill9(first);
      expect(await storedText(pool, id)).toBe(before);
    }, 20_000);
  });
});

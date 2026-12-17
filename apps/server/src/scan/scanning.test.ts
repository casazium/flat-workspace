import { testDatabase } from "@workspace/db/testing";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureWorkspace } from "../invites.ts";
import { ScanError, type Scanner, type Verdict } from "./clamd.ts";
import { Malware, MAX_SCANS, MAX_SCANS_EACH, recordVerdict, ScannerDown, SCANNING_OFF, scanning, signaturesAge, TooManyScans } from "./scanning.ts";

/**
 * The malware check's service (M7 PR 6c): how many files are checked at once, in all and per person; what a verdict or
 * a failure becomes; the scanner's state for the health check; and verdicts recorded newest-wins.
 */

const db = await testDatabase();
const pool = db.pool;
const WS = "w_scanning";
beforeAll(async () => {
  await ensureWorkspace(pool, WS, "Scanning");
});
afterAll(async () => {
  await db.drop();
});

type Logged = { level: "info" | "warn" | "error"; message: string };
function logger() {
  const lines: Logged[] = [];
  return {
    lines,
    log: {
      info: (message: string) => lines.push({ level: "info", message }),
      warn: (message: string) => lines.push({ level: "warn", message }),
      error: (message: string) => lines.push({ level: "error", message }),
    },
  };
}

/** A scanner whose scans wait until the test answers them, one by one, in the order they arrived. */
function heldScanner(version: () => Promise<string> = async () => "ClamAV 1.4.7/28210/Wed Dec 16 06:26:32 2026") {
  const pending: Array<{ bytes: Promise<Buffer>; answer: (v: Verdict | Error) => void }> = [];
  const scanner: Scanner = {
    scan: (file) =>
      new Promise<Verdict>((resolve, reject) => {
        const bytes = (async () => {
          const parts: Buffer[] = [];
          for await (const part of file) parts.push(part as Buffer);
          return Buffer.concat(parts);
        })();
        pending.push({ bytes, answer: (v) => (v instanceof Error ? reject(v) : resolve(v)) });
      }),
    ping: async () => true,
    version,
  };
  return { scanner, pending };
}

const file = (text = "hello") => () => Readable.from([Buffer.from(text)]);
const tick = () => new Promise((r) => setImmediate(r));
const HASH = (n: number) => n.toString(16).padStart(64, "0");
const verdictOf = async (hash: string) =>
  (await pool.query<{ verdict: string; signature: string | null; engine: string | null; scanned_at: Date }>("SELECT verdict, signature, engine, scanned_at FROM app.file_scan WHERE workspace_id = $1 AND content_hash = $2", [WS, hash])).rows[0];

describe("positive", () => {
  it("passes a clean file, reads its bytes from the opener, and names the engine last probed", async () => {
    const { scanner, pending } = heldScanner();
    const { log } = logger();
    const s = scanning(scanner, { log });
    expect(s.on).toBe(true);
    await s.probe();
    const checking = s.check(file("bytes to check"), "u1");
    await tick();
    expect((await pending[0]!.bytes).toString()).toBe("bytes to check");
    pending[0]!.answer({ kind: "clean" });
    expect(await checking).toEqual({ engine: "ClamAV 1.4.7/28210/Wed Dec 16 06:26:32 2026" });
  });

  it("refuses a file with malware, naming what was found", async () => {
    const { scanner, pending } = heldScanner();
    const s = scanning(scanner, { log: logger().log });
    const checking = s.check(file(), "u1");
    await tick();
    pending[0]!.answer({ kind: "infected", signature: "Win.Test.EICAR_HDB-1" });
    const error = await checking.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Malware);
    expect((error as Malware).signature).toBe("Win.Test.EICAR_HDB-1");
    expect((error as Malware).message).toBe("it holds malware (Win.Test.EICAR_HDB-1)");
  });

  it("reports the scanner ok with its signatures' age after a probe, and off when scanning is off", async () => {
    const { scanner } = heldScanner();
    const now = Date.parse("2026-12-17T12:00:00Z");
    const s = scanning(scanner, { log: logger().log, now: () => now });
    expect(s.state()).toEqual({ scanner: "down", signaturesDays: null });
    expect(await s.probe()).toEqual({ scanner: "ok", signaturesDays: 1 });
    expect(s.state()).toEqual({ scanner: "ok", signaturesDays: 1 });
    expect(SCANNING_OFF.on).toBe(false);
    expect(SCANNING_OFF.state()).toEqual({ scanner: "off", signaturesDays: null });
    expect(await SCANNING_OFF.probe()).toEqual({ scanner: "off", signaturesDays: null });
  });

  it("checks nothing with scanning off, and never opens the file", async () => {
    let opened = false;
    expect(
      await SCANNING_OFF.check(() => {
        opened = true;
        return Readable.from([]);
      }, "u1"),
    ).toBeNull();
    expect(opened).toBe(false);
    SCANNING_OFF.start();
    SCANNING_OFF.stop();
  });

  it("records a verdict, and a newer one replaces it", async () => {
    await recordVerdict(pool, WS, HASH(1), { kind: "clean" }, "ClamAV 1", new Date("2026-12-01T00:00:00Z"));
    expect(await verdictOf(HASH(1))).toMatchObject({ verdict: "clean", signature: null, engine: "ClamAV 1" });
    await recordVerdict(pool, WS, HASH(1), { kind: "infected", signature: "Sig.A" }, "ClamAV 2", new Date("2026-12-02T00:00:00Z"));
    expect(await verdictOf(HASH(1))).toMatchObject({ verdict: "infected", signature: "Sig.A", engine: "ClamAV 2" });
    await recordVerdict(pool, WS, HASH(1), { kind: "clean" }, null, new Date("2026-12-03T00:00:00Z"));
    expect(await verdictOf(HASH(1))).toMatchObject({ verdict: "clean", signature: null, engine: null });
  });

  it("probes on start and every interval until stopped", async () => {
    let calls = 0;
    const { scanner } = heldScanner(async () => {
      calls++;
      return "ClamAV 1.4.7/1/Wed Dec 16 06:26:32 2026";
    });
    const s = scanning(scanner, { log: logger().log, every: 20 });
    s.start();
    s.start();
    await expect.poll(() => calls, { timeout: 2_000 }).toBeGreaterThanOrEqual(3);
    s.stop();
    const seen = calls;
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(seen);
    s.stop();
  });
});

describe("negative", () => {
  it("turns a scanner that can't check the file into ScannerDown, logged", async () => {
    const { scanner, pending } = heldScanner();
    const { log, lines } = logger();
    const s = scanning(scanner, { log });
    const checking = s.check(file(), "u1");
    await tick();
    pending[0]!.answer(new ScanError("clamd didn't answer within 120 s"));
    await expect(checking).rejects.toThrow(ScannerDown);
    await expect(checking).rejects.toThrow("files can't be checked for malware right now");
    expect(lines).toContainEqual({ level: "error", message: "malware scanner: a file couldn't be checked" });
  });

  it("lets other errors through as they are, such as a file that can't be read", async () => {
    const { scanner, pending } = heldScanner();
    const s = scanning(scanner, { log: logger().log });
    const checking = s.check(file(), "u1");
    await tick();
    pending[0]!.answer(new Error("ENOENT"));
    await expect(checking).rejects.toThrow("ENOENT");
    // And the slot it held is given back: the next file is checked.
    const next = s.check(file(), "u1");
    await tick();
    pending[1]!.answer({ kind: "clean" });
    await expect(next).resolves.toEqual({ engine: null });
  });

  it("refuses one person's third file while two are being checked, with TooManyScans", async () => {
    const { scanner, pending } = heldScanner();
    const s = scanning(scanner, { log: logger().log });
    const first = s.check(file(), "u1");
    const second = s.check(file(), "u1");
    await expect(s.check(file(), "u1")).rejects.toThrow(TooManyScans);
    // Someone else's goes ahead.
    const theirs = s.check(file(), "u2");
    await tick();
    expect(pending).toHaveLength(3);
    for (const p of pending) p.answer({ kind: "clean" });
    await Promise.all([first, second, theirs]);
    // Once theirs are done, the person may check again.
    const again = s.check(file(), "u1");
    await tick();
    pending[3]!.answer({ kind: "clean" });
    await expect(again).resolves.toBeDefined();
  });

  it("reports the scanner down when a probe fails, and warns once when it goes from ok to down", async () => {
    let up = true;
    const { scanner } = heldScanner(async () => {
      if (!up) throw new ScanError("connect ECONNREFUSED");
      return "ClamAV 1.4.7/1/Wed Dec 16 06:26:32 2026";
    });
    const { log, lines } = logger();
    const s = scanning(scanner, { log });
    await s.probe();
    up = false;
    expect(await s.probe()).toEqual({ scanner: "down", signaturesDays: null });
    await s.probe();
    expect(lines.filter((l) => l.message.includes("clamd doesn't answer"))).toHaveLength(1);
  });

  it("warns when the signatures are older than three days", async () => {
    const { scanner } = heldScanner(async () => "ClamAV 1.4.7/28000/Fri Dec 11 06:00:00 2026");
    const { log, lines } = logger();
    const s = scanning(scanner, { log, now: () => Date.parse("2026-12-17T12:00:00Z") });
    expect(await s.probe()).toEqual({ scanner: "ok", signaturesDays: 6 });
    expect(lines).toContainEqual({ level: "warn", message: "malware scanner: its signatures are 6 days old; is freshclam failing?" });
  });

  it("refuses a verdict the table's rules don't allow", async () => {
    await expect(recordVerdict(pool, WS, "not-a-hash", { kind: "clean" }, null, new Date())).rejects.toThrow();
    await expect(recordVerdict(pool, WS, HASH(2), { kind: "infected", signature: "has space" }, null, new Date())).rejects.toThrow();
    await expect(recordVerdict(pool, "w_no_such", HASH(2), { kind: "clean" }, null, new Date())).rejects.toThrow();
    await expect(
      pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, scanned_at) VALUES ($1, $2, 'clean', 'Sig', now())", [WS, HASH(3)]),
    ).rejects.toThrow();
    await expect(pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, scanned_at) VALUES ($1, $2, 'infected', now())", [WS, HASH(3)])).rejects.toThrow();
  });
});

describe("negative, waiting and probing", () => {
  it("refuses a file that waited too long for a place, as the scanner being down, and keeps the order for the rest", async () => {
    const { scanner, pending } = heldScanner();
    const s = scanning(scanner, { log: logger().log, max: 1, queueMs: 50 });
    const first = s.check(file(), "u1");
    const waited = s.check(file(), "u2");
    await expect(waited).rejects.toThrow("files are waiting to be checked for malware");
    await expect(waited).rejects.toBeInstanceOf(ScannerDown);
    // Its place is gone, so the next file starts when the first ends.
    const third = s.check(file("third"), "u3");
    await tick();
    pending[0]!.answer({ kind: "clean" });
    await first;
    await tick();
    await tick();
    expect((await pending[1]!.bytes).toString()).toBe("third");
    pending[1]!.answer({ kind: "clean" });
    await third;
  });

  it("probes through the prober it's given, never the scanning client, and one probe at a time", async () => {
    let scans = 0;
    let probes = 0;
    let answer: (v: string) => void = () => {};
    const scanner: Scanner = { scan: async () => ({ kind: "clean" }), ping: async () => true, version: async () => (scans++, "ClamAV x/1/Wed Dec 16 06:26:32 2026") };
    const prober: Scanner = { ...scanner, version: () => (probes++, new Promise<string>((r) => (answer = r))) };
    const s = scanning(scanner, { log: logger().log, prober });
    const a = s.probe();
    const b = s.probe();
    expect(probes).toBe(1);
    answer("ClamAV 1.4.7/1/Wed Dec 16 06:26:32 2026");
    expect(await a).toEqual(await b);
    expect(scans).toBe(0);
    // Once it answered, the next probe asks again.
    const c = s.probe();
    expect(probes).toBe(2);
    answer("ClamAV 1.4.7/1/Wed Dec 16 06:26:32 2026");
    await c;
  });
});

describe("edge cases", () => {
  it(`checks at most ${MAX_SCANS} files at once, and starts the next as soon as one ends, in order`, async () => {
    const { scanner, pending } = heldScanner();
    const s = scanning(scanner, { log: logger().log });
    const all = Array.from({ length: MAX_SCANS + 2 }, (_, i) => s.check(file(`f${i}`), `u${i}`));
    await tick();
    expect(pending).toHaveLength(MAX_SCANS);
    pending[0]!.answer({ kind: "clean" });
    await tick();
    await tick();
    expect(pending).toHaveLength(MAX_SCANS + 1);
    expect((await pending[MAX_SCANS]!.bytes).toString()).toBe(`f${MAX_SCANS}`);
    for (const p of pending.slice(1)) p.answer({ kind: "clean" });
    await tick();
    await tick();
    expect(pending).toHaveLength(MAX_SCANS + 2);
    pending.at(-1)!.answer({ kind: "infected", signature: "S" });
    const settled = await Promise.allSettled(all);
    expect(settled.map((r) => r.status)).toEqual([...Array<string>(MAX_SCANS + 1).fill("fulfilled"), "rejected"]);
  });

  it("frees a person's place even when their file fails, and counts a person waiting for a slot", async () => {
    const { scanner, pending } = heldScanner();
    const s = scanning(scanner, { log: logger().log, max: 1, each: MAX_SCANS_EACH });
    const a = s.check(file(), "u1");
    const b = s.check(file(), "u1");
    // u1's second is waiting for the one slot, and still counts.
    await expect(s.check(file(), "u1")).rejects.toThrow(TooManyScans);
    await tick();
    pending[0]!.answer(new ScanError("x"));
    await expect(a).rejects.toThrow(ScannerDown);
    await tick();
    await tick();
    pending[1]!.answer({ kind: "clean" });
    await b;
    const c = s.check(file(), "u1");
    const d = s.check(file(), "u1");
    await tick();
    pending[2]!.answer({ kind: "clean" });
    await tick();
    await tick();
    pending[3]!.answer({ kind: "clean" });
    await Promise.all([c, d]);
  });

  it("reads the signatures' age from clamd's version line, and nothing from a line without a date", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    expect(signaturesAge("ClamAV 1.4.7/28210/Thu Dec 17 06:26:32 2026", now)).toBe(0);
    expect(signaturesAge("ClamAV 1.4.7/28210/Wed Dec 16 12:00:00 2026", now)).toBe(1);
    // A date ahead of the server's clock is today's.
    expect(signaturesAge("ClamAV 1.4.7/28210/Fri Dec 18 06:26:32 2026", now)).toBe(0);
    expect(signaturesAge("ClamAV 1.4.7", now)).toBeNull();
    expect(signaturesAge("ClamAV 1.4.7/28210/not a date", now)).toBeNull();
    expect(signaturesAge("", now)).toBeNull();
  });

  it("keeps the newer verdict when an older one arrives late, and replaces one of the same moment", async () => {
    const at = new Date("2026-12-10T00:00:00Z");
    await recordVerdict(pool, WS, HASH(4), { kind: "infected", signature: "New" }, null, at);
    await recordVerdict(pool, WS, HASH(4), { kind: "clean" }, null, new Date("2026-12-09T00:00:00Z"));
    expect(await verdictOf(HASH(4))).toMatchObject({ verdict: "infected", signature: "New" });
    await recordVerdict(pool, WS, HASH(4), { kind: "clean" }, null, at);
    expect(await verdictOf(HASH(4))).toMatchObject({ verdict: "clean" });
  });

  it("keeps an engine line up to 300 characters, cut there, and a 200-character signature", async () => {
    await recordVerdict(pool, WS, HASH(5), { kind: "infected", signature: "S".repeat(200) }, "E".repeat(400), new Date());
    const row = await verdictOf(HASH(5));
    expect(row?.engine).toBe("E".repeat(300));
    expect(row?.signature).toBe("S".repeat(200));
    await expect(recordVerdict(pool, WS, HASH(6), { kind: "infected", signature: "S".repeat(201) }, null, new Date())).rejects.toThrow();
  });

  it("leaves nothing of a workspace's verdicts once it is deleted", async () => {
    await ensureWorkspace(pool, "w_scanning_gone", "Gone");
    await recordVerdict(pool, "w_scanning_gone", HASH(7), { kind: "clean" }, null, new Date());
    await pool.query("DELETE FROM app.workspace WHERE id = 'w_scanning_gone'");
    expect((await pool.query("SELECT 1 FROM app.file_scan WHERE workspace_id = 'w_scanning_gone'")).rowCount).toBe(0);
  });
});

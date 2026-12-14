import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Fenced, PageNotFound } from "./store.ts";
import { edit, page, paragraph } from "./testkit.ts";
import { PageWriter } from "./writer.ts";

/** A controllable append: records rows, and can fail, fence or hang. */
function fakeStore() {
  const rows: Uint8Array[] = [];
  let failures = 0;
  let fenced = false;
  const gates: (() => void)[] = [];
  let hold = false;
  return {
    rows,
    failNext: (n: number) => (failures = n),
    fence: () => (fenced = true),
    hold: (on: boolean) => {
      hold = on;
      if (!on) for (const release of gates.splice(0)) release();
    },
    append: async (u: Uint8Array) => {
      if (hold) await new Promise<void>((r) => gates.push(r));
      if (fenced) throw new Fenced("fenced");
      if (failures > 0) {
        failures--;
        throw new Error("database unavailable");
      }
      rows.push(u);
      return rows.length;
    },
  };
}

/** Rebuild a document from rows, in order. */
function replay(rows: Uint8Array[]): Y.Doc {
  const doc = new Y.Doc();
  for (const r of rows) Y.applyUpdate(doc, r);
  return doc;
}

const body = (doc: Y.Doc) => doc.getXmlFragment("body").toString();

describe("PageWriter", () => {
  describe("positive", () => {
    it("writes every update and reports what's persisted", async () => {
      const store = fakeStore();
      const persisted: number[] = [];
      const writer = new PageWriter({ append: store.append, onPersisted: (n) => persisted.push(n) });
      const doc = page(3);
      writer.push(Y.encodeStateAsUpdate(doc), 0);
      for (let i = 1; i <= 3; i++) writer.push(edit(doc, (b) => b.insert(0, [paragraph(`w${i}`)])), i);
      await writer.idle();
      expect(body(replay(store.rows))).toBe(body(doc));
      expect(writer.persisted).toBe(3);
      expect(persisted.at(-1)).toBe(3);
      expect(writer.pending).toBe(false);
    });

    it("gives each row one author: what different people sent isn't merged, in the order it came", async () => {
      const rows: Array<{ author: string | null; spans: number }> = [];
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      let failures = 1;
      const writer = new PageWriter({
        retryBaseMs: 1,
        append: async (_u, credit) => {
          await held;
          if (failures-- > 0) throw new Error("database unavailable");
          return rows.push({ author: credit.author, spans: credit.spans.length });
        },
      });
      const doc = page(3);
      const from = (author: string | null, i: number) => writer.push(edit(doc, (b) => b.insert(0, [paragraph(`w${i}`)])), i, { author, spans: author === null ? [] : [{ client: i, clock: 0, user: author }] });
      ["ann", "ben", "ben", null, "ann"].forEach((author, i) => from(author, i + 1));
      release();
      await writer.idle();
      expect(rows).toEqual([
        { author: "ann", spans: 1 },
        { author: "ben", spans: 2 },
        { author: null, spans: 0 },
        { author: "ann", spans: 1 },
      ]);
      expect(writer.persisted).toBe(5);
    });

    it("starts a row with each update that keeps the page before it, and merges what follows into it", async () => {
      const rows: Array<{ author: string | null; before: string | undefined }> = [];
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const writer = new PageWriter({
        append: async (_u, credit) => {
          await held;
          return rows.push({ author: credit.author, before: credit.before?.kind });
        },
      });
      const doc = page(3);
      const before = { kind: "restore" as const, snapshot: Y.encodeStateAsUpdate(doc) };
      [undefined, undefined, before, undefined, before].forEach((b, i) => writer.push(edit(doc, (body) => body.insert(0, [paragraph(`k${i}`)])), i + 1, { author: "ann", spans: [], ...(b === undefined ? {} : { before: b }) }));
      release();
      await writer.idle();
      // The first is written at once, alone; the rest waited for it.
      expect(rows).toEqual([{ author: "ann", before: undefined }, { author: "ann", before: undefined }, { author: "ann", before: "restore" }, { author: "ann", before: "restore" }]);
    });

    it("writes an agent's change as a row of its own, merging nothing after it into it", async () => {
      const rows: Array<{ before: string | undefined; bytes: number }> = [];
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      const writer = new PageWriter({
        append: async (u, credit) => {
          await held;
          return rows.push({ before: credit.before?.kind, bytes: u.length });
        },
      });
      const doc = page(3);
      const agent = { kind: "agent" as const, snapshot: Y.encodeStateAsUpdate(doc), agent: { via: "chat" as const, key: "c_1" } };
      [undefined, undefined, agent, undefined, undefined].forEach((b, i) => writer.push(edit(doc, (body) => body.insert(0, [paragraph(`k${i}`)])), i + 1, { author: "ann", spans: [], ...(b === undefined ? {} : { before: b }) }));
      release();
      await writer.idle();
      // The first alone, the second, the agent's alone, then the two after it together.
      expect(rows.map((r) => r.before)).toEqual([undefined, undefined, "agent", undefined]);
      expect(writer.persisted).toBe(5);
    });

    it("merges updates that arrive while a write is in flight into one row", async () => {
      const store = fakeStore();
      const writer = new PageWriter({ append: store.append });
      const doc = page(3);
      store.hold(true);
      writer.push(Y.encodeStateAsUpdate(doc), 0);
      for (let i = 1; i <= 50; i++) writer.push(edit(doc, (b) => b.insert(0, [paragraph(`m${i}`)])), i);
      store.hold(false);
      await writer.idle();
      expect(store.rows).toHaveLength(2);
      expect(writer.rows).toBe(2);
      expect(body(replay(store.rows))).toBe(body(doc));
    });
  });

  describe("negative", () => {
    it("retries the same bytes after failures, so later updates that depend on them still load", async () => {
      const store = fakeStore();
      const errors: number[] = [];
      const writer = new PageWriter({ append: store.append, retryBaseMs: 1, onError: (_e, attempt) => errors.push(attempt) });
      const doc = page(3);
      writer.push(Y.encodeStateAsUpdate(doc), 0);
      await writer.idle();
      store.failNext(3);
      writer.push(edit(doc, (b) => b.insert(0, [paragraph("first")])), 1);
      writer.push(edit(doc, (b) => b.insert(0, [paragraph("second")])), 2);
      await writer.idle();
      expect(errors).toEqual([1, 2, 3]);
      expect(body(replay(store.rows))).toBe(body(doc));
      expect(writer.persisted).toBe(2);
    });

    it("doesn't report updates as persisted while the database is failing", async () => {
      vi.useFakeTimers();
      try {
        const store = fakeStore();
        const persisted: number[] = [];
        const writer = new PageWriter({ append: store.append, retryBaseMs: 100, onPersisted: (n) => persisted.push(n) });
        store.failNext(100);
        writer.push(new Uint8Array([0, 0]), 1);
        await vi.advanceTimersByTimeAsync(2_000);
        expect(persisted).toEqual([]);
        expect(writer.persisted).toBe(0);
        expect(writer.pending).toBe(true);
        store.failNext(0);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(persisted).toEqual([1]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops when fenced, reports it once, and drops further updates", async () => {
      const store = fakeStore();
      const fenced = vi.fn();
      const writer = new PageWriter({ append: store.append, onFenced: fenced });
      store.fence();
      writer.push(new Uint8Array([0, 0]), 1);
      await writer.idle();
      writer.push(new Uint8Array([0, 0]), 2);
      await writer.idle();
      expect(fenced).toHaveBeenCalledTimes(1);
      expect(writer.fenced).toBe(true);
      expect(writer.pending).toBe(false);
      expect(store.rows).toHaveLength(0);
    });

    it("stops on a deleted page instead of retrying forever", async () => {
      const fenced = vi.fn();
      const append = vi.fn(async () => {
        throw new PageNotFound("gone");
      });
      const writer = new PageWriter({ append, onFenced: fenced, retryBaseMs: 1 });
      writer.push(new Uint8Array([0, 0]), 1);
      await writer.idle();
      expect(append).toHaveBeenCalledTimes(1);
      expect(fenced).toHaveBeenCalledTimes(1);
      expect(writer.pending).toBe(false);
    });

    it("survives callbacks that throw, without unhandled rejections", async () => {
      const store = fakeStore();
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const writer = new PageWriter({
        append: store.append,
        onPersisted: () => {
          throw new Error("callback bug");
        },
        onRow: () => {
          throw new Error("callback bug");
        },
      });
      writer.push(new Uint8Array([0, 0]), 1);
      await writer.idle();
      expect(store.rows).toHaveLength(1);
      expect(spy).toHaveBeenCalled();
      spy.mockRestore();
    });
  });

  describe("edge cases", () => {
    it("resolves idle() immediately when nothing is pending, and after stop()", async () => {
      const store = fakeStore();
      const writer = new PageWriter({ append: store.append });
      await writer.idle();
      store.hold(true);
      writer.push(new Uint8Array([0, 0]), 1);
      const waiting = writer.idle();
      writer.stop();
      await waiting;
      expect(writer.fenced).toBe(true);
      store.hold(false);
    });

    it("caps the retry delay", async () => {
      vi.useFakeTimers();
      try {
        const store = fakeStore();
        let attempts = 0;
        const writer = new PageWriter({ append: store.append, retryBaseMs: 100, retryMaxMs: 400, onError: () => attempts++ });
        store.failNext(1_000);
        writer.push(new Uint8Array([0, 0]), 1);
        await vi.advanceTimersByTimeAsync(4_000);
        // Delays 100, 200, 400, 400, ... so about 11 attempts in 4 s (not 6, as uncapped doubling would give).
        expect(attempts).toBeGreaterThanOrEqual(10);
        writer.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the highest number persisted even if batches complete out of number order", async () => {
      const store = fakeStore();
      const writer = new PageWriter({ append: store.append });
      writer.push(new Uint8Array([0, 0]), 5);
      writer.push(new Uint8Array([0, 0]), 3);
      await writer.idle();
      expect(writer.persisted).toBe(5);
    });
  });
});

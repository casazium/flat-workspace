import * as Y from "yjs";
import type { Before } from "./history.ts";
import { Fenced, PageNotFound } from "./store.ts";

/**
 * Per-page writer (design 1.4). Every live-document update is queued with the gate's accept number; one
 * insert is in flight at a time, and updates queued meanwhile are merged into the next row, as long as one person sent
 * them: a row names its author (M5 PR 2). One that keeps the page before it starts a row of its own. A failed insert
 * is retried with the same bytes (a later update from the same client depends on it, so skipping it would
 * leave everything after it parked on load). The writer never throws: callers get callbacks instead.
 */

/** `user` sent every item of the Yjs client `client` from `clock` on, until another span for that client. */
export type Span = { client: number; clock: number; user: string };
/**
 * Who an update is from: its sender (null for the server's own edits), and the clients they're newly the author of.
 * `before`: the page just before this update, kept as a version with it (M5 PR 4).
 */
export type Credit = { author: string | null; spans: readonly Span[]; before?: Before };
const NOBODY: Credit = { author: null, spans: [] };

export type WriterOptions = {
  append: (update: Uint8Array, credit: Credit) => Promise<number>;
  /** All updates numbered up to `n` are in Postgres. */
  onPersisted?: (n: number) => void;
  /** A row was written (for compaction triggers). */
  onRow?: () => void;
  /** Another process holds the page now, or the page was deleted; this writer has stopped. */
  onFenced?: (error: Fenced | PageNotFound) => void;
  /** A write failed and will be retried. */
  onError?: (error: unknown, attempt: number) => void;
  retryBaseMs?: number;
  retryMaxMs?: number;
};

export class PageWriter {
  private queue: { update: Uint8Array; n: number; credit: Credit }[] = [];
  private inFlight: Promise<void> | null = null;
  /** What the insert in flight credits. */
  private writing: Credit | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private stopped = false;
  private waiters: (() => void)[] = [];
  /** Highest accept number known to be in Postgres. */
  persisted = 0;
  /** Rows written by this writer. */
  rows = 0;
  private readonly opts: Required<Omit<WriterOptions, "append">> & Pick<WriterOptions, "append">;

  constructor(opts: WriterOptions) {
    this.opts = { onPersisted: () => {}, onRow: () => {}, onFenced: () => {}, onError: () => {}, retryBaseMs: 50, retryMaxMs: 5_000, ...opts };
  }

  /** Queue an update. `n` is the gate's accept number after this update (0 for server-made updates). */
  push(update: Uint8Array, n: number, credit: Credit = NOBODY): void {
    if (this.stopped) return;
    this.queue.push({ update, n, credit });
    this.kick();
  }

  /** True while updates are queued, in flight or waiting to retry. */
  get pending(): boolean {
    return !this.stopped && (this.queue.length > 0 || this.inFlight !== null || this.retryTimer !== null);
  }

  /** True while an update that keeps the page before it isn't stored yet: the page's document already has it. */
  get keeping(): boolean {
    return !this.stopped && (this.writing?.before !== undefined || this.queue.some((q) => q.credit.before !== undefined));
  }

  get fenced(): boolean {
    return this.stopped;
  }

  /** Resolves once nothing is pending (or the writer has stopped). */
  idle(): Promise<void> {
    if (!this.pending || this.stopped) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Stop retrying; queued updates are dropped (their clients still hold them and re-send on reconnect). */
  stop(): void {
    this.stopped = true;
    this.queue = [];
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.settle();
  }

  private kick(): void {
    if (this.inFlight || this.retryTimer || this.stopped || this.queue.length === 0) return;
    const { author, before } = this.queue[0]!.credit;
    // An agent's change is a row of its own: the version kept after it holds that change and nothing else.
    const other = this.queue.findIndex((q, i) => q.credit.author !== author || (i > 0 && (q.credit.before !== undefined || before?.kind === "agent")));
    const batch = this.queue.splice(0, other === -1 ? this.queue.length : other);
    const merged = batch.length === 1 ? batch[0]!.update : Y.mergeUpdates(batch.map((b) => b.update));
    const n = Math.max(...batch.map((b) => b.n));
    const credit: Credit = { author, spans: batch.flatMap((b) => b.credit.spans), ...(before === undefined ? {} : { before }) };
    this.writing = credit;
    this.inFlight = this.write(merged, n, credit).finally(() => {
      this.inFlight = null;
      this.writing = null;
      this.kick();
      this.settle();
    });
  }

  private async write(merged: Uint8Array, n: number, credit: Credit): Promise<void> {
    try {
      await this.opts.append(merged, credit);
      this.attempt = 0;
      this.rows++;
      if (n > this.persisted) this.persisted = n;
      safely(() => this.opts.onRow());
      safely(() => this.opts.onPersisted(this.persisted));
    } catch (error) {
      if (error instanceof Fenced || error instanceof PageNotFound) {
        this.stop();
        safely(() => this.opts.onFenced(error));
        return;
      }
      // Put the same bytes back at the front, so they're retried before anything that depends on them.
      this.queue.unshift({ update: merged, n, credit });
      this.attempt++;
      safely(() => this.opts.onError(error, this.attempt));
      const delay = Math.min(this.opts.retryMaxMs, this.opts.retryBaseMs * 2 ** (this.attempt - 1));
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.kick();
      }, delay);
    }
  }

  private settle(): void {
    if (this.pending && !this.stopped) return;
    for (const resolve of this.waiters.splice(0)) resolve();
  }
}

/** Run a callback, never letting it throw into the writer. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch (error) {
    console.error("page writer callback failed", error);
  }
}

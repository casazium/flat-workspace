import type pg from "pg";
import type { Readable } from "node:stream";
import { ScanError, type Scanner, type Verdict } from "./clamd.ts";

/**
 * Checking files for malware (M7 PR 6c; docs/design/m7-6c-scanning.md; decision 0097): limits on how many scans run at
 * once, the scanner's state for the health check, and the verdicts recorded.
 */

/** A file the scanner found malware in. */
export class Malware extends Error {
  override name = "Malware";
  readonly signature: string;
  constructor(signature: string) {
    super(`it holds malware (${signature})`);
    this.signature = signature;
  }
}

/** The scanner couldn't check a file: nothing unchecked is kept while scanning is on. */
export class ScannerDown extends Error {
  override name = "ScannerDown";
}

/** One person has as many files being checked as they may at once. */
export class TooManyScans extends Error {
  override name = "TooManyScans";
}

export type ScannerState = { scanner: "ok" | "down" | "off"; signaturesDays: number | null };

export type Scanning = {
  /** Whether files are checked at all. */
  readonly on: boolean;
  /**
   * Checks a file, as `who` (a person's id, or an import's): clean, or throws Malware, ScannerDown or TooManyScans.
   * With scanning off it answers null and opens nothing.
   */
  check(open: () => Readable, who: string): Promise<{ engine: string | null } | null>;
  /** The scanner's state as last probed, for /api/health. */
  state(): ScannerState;
  /** Probes now: whether clamd answers, and how old its signatures are. */
  probe(): Promise<ScannerState>;
  /** Starts probing every PROBE_MS; stop() ends it. */
  start(): void;
  stop(): void;
};

/** How many uploads and imports are checked at once across the server, below clamd's 10 threads. */
export const MAX_SCANS = 4;
/** How many of one person's files are checked at once; past that, 429. */
export const MAX_SCANS_EACH = 2;
export const PROBE_MS = 60_000;
/** How long a probe waits for clamd's answer: a hung clamd shows as down within this. */
export const PROBE_TIMEOUT_MS = 5_000;
/** How long a file waits for one of the MAX_SCANS places before it is refused as the scanner being busy. */
export const QUEUE_WAIT_MS = 60_000;
/** Signatures older than this are logged as a warning: freshclam is likely failing. */
export const STALE_SIGNATURES_DAYS = 3;

type Log = { info: (m: string) => void; warn: (m: string) => void; error: (m: string, e?: unknown) => void };

/** The age in days of the signatures a clamd version line names, as "ClamAV 1.4.7/28210/Sun Dec 13 06:26:32 2026". */
export function signaturesAge(version: string, now: number): number | null {
  const date = /^ClamAV [^/]+\/\d+\/(.+)$/.exec(version)?.[1];
  const at = date === undefined ? NaN : Date.parse(`${date} UTC`);
  return Number.isNaN(at) ? null : Math.max(0, Math.floor((now - at) / 86_400_000));
}

/** Scanning off: nothing is checked, and the health check says so. */
export const SCANNING_OFF: Scanning = {
  on: false,
  check: async () => null,
  state: () => ({ scanner: "off", signaturesDays: null }),
  probe: async () => ({ scanner: "off", signaturesDays: null }),
  start: () => {},
  stop: () => {},
};

export function scanning(
  scanner: Scanner,
  {
    log,
    max = MAX_SCANS,
    each = MAX_SCANS_EACH,
    now = Date.now,
    every = PROBE_MS,
    queueMs = QUEUE_WAIT_MS,
    prober = scanner,
  }: {
    log: Log;
    max?: number;
    each?: number;
    now?: () => number;
    every?: number;
    queueMs?: number;
    /** The client probes go through: one with a short timeout (PROBE_TIMEOUT_MS), not the scans' 120 s. */
    prober?: Scanner;
  },
): Scanning {
  let running = 0;
  const waiting: Array<() => void> = [];
  let inFlight: Promise<ScannerState> | null = null;
  const byWho = new Map<string, number>();
  let current: ScannerState = { scanner: "down", signaturesDays: null };
  let engine: string | null = null;
  let probing: ReturnType<typeof setInterval> | null = null;

  const slot = async (): Promise<void> => {
    if (running < max) {
      running++;
      return;
    }
    // A file waits at most queueMs for a place, so scans that take long can't hold every other upload indefinitely.
    await new Promise<void>((resolve, reject) => {
      const go = () => {
        clearTimeout(late);
        resolve();
      };
      const late = setTimeout(() => {
        const at = waiting.indexOf(go);
        if (at >= 0) waiting.splice(at, 1);
        reject(new ScannerDown("files are waiting to be checked for malware; try again in a minute"));
      }, queueMs);
      waiting.push(go);
    });
  };
  const release = () => {
    const next = waiting.shift();
    if (next !== undefined) next();
    else running--;
  };

  const probeOnce = async (): Promise<ScannerState> => {
    try {
      engine = await prober.version();
      const days = signaturesAge(engine, now());
      if (days !== null && days > STALE_SIGNATURES_DAYS) log.warn(`malware scanner: its signatures are ${days} days old; is freshclam failing?`);
      current = { scanner: "ok", signaturesDays: days };
    } catch {
      if (current.scanner === "ok") log.warn("malware scanner: clamd doesn't answer; uploads are refused until it does");
      current = { scanner: "down", signaturesDays: null };
    }
    return current;
  };  // One probe at a time: a late answer never overwrites a newer one.
  const probe = (): Promise<ScannerState> => (inFlight ??= probeOnce().finally(() => (inFlight = null)));


  return {
    on: true,
    check: async (open, who) => {
      const mine = byWho.get(who) ?? 0;
      if (mine >= each) throw new TooManyScans("you have files being checked already; try again in a moment");
      byWho.set(who, mine + 1);
      try {
        await slot();
        let verdict: Verdict;
        try {
          verdict = await scanner.scan(open());
        } catch (error) {
          if (error instanceof ScanError) {
            log.error("malware scanner: a file couldn't be checked", error);
            throw new ScannerDown("files can't be checked for malware right now; try again in a minute");
          }
          throw error;
        } finally {
          release();
        }
        if (verdict.kind === "infected") throw new Malware(verdict.signature);
        return { engine };
      } finally {
        const left = byWho.get(who)! - 1;
        if (left === 0) byWho.delete(who);
        else byWho.set(who, left);
      }
    },
    state: () => current,
    probe,
    start: () => {
      if (probing !== null) return;
      void probe();
      probing = setInterval(() => void probe(), every);
      probing.unref?.();
    },
    stop: () => {
      if (probing !== null) clearInterval(probing);
      probing = null;
    },
  };
}

/**
 * Records a verdict, never over a newer one. The caller holds the workspace's attachments lock in `client`'s transaction
 * and has made sure a row names the file, or is adding that row in the same transaction.
 */
export async function recordVerdict(
  client: pg.ClientBase | pg.Pool,
  workspaceId: string,
  hash: string,
  verdict: Verdict,
  engine: string | null,
  scannedAt: Date,
): Promise<void> {
  await client.query(
    `INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, engine, scanned_at) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (workspace_id, content_hash) DO UPDATE SET verdict = excluded.verdict, signature = excluded.signature, engine = excluded.engine, scanned_at = excluded.scanned_at
     WHERE excluded.scanned_at >= app.file_scan.scanned_at`,
    [workspaceId, hash, verdict.kind, verdict.kind === "infected" ? verdict.signature : null, engine === null ? null : engine.slice(0, 300), scannedAt],
  );
}

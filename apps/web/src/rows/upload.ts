import type { CrudEntry } from "@powersync/common";
import type { OnSignedOut } from "./store.ts";
import type { Unsaved } from "./writes.ts";
import { gatedFetch } from "../workspace/api.ts";

/**
 * Sends PowerSync's upload queue to `POST /api/sync/upload`, one transaction at a time (M2 PR 10b; docs/design/m2-sync.md,
 * "The client connector"). The queue is first in, first out, and a device with changes waiting never reaches the
 * checkpoint that removes what it may no longer see, so nothing may stay at the head for ever:
 *
 * - a 200 whose results name every change exactly once completes the transaction; refused changes go to the
 *   "couldn't save" list with their reason;
 * - network errors and 5xx are retried, by PowerSync, for as long as they last;
 * - a 401 asks whether the session is really gone; if so the app shows sign-in, and the queue waits on the device. It
 *   waits too when someone else is signed in, and the app opens again as them: each request names whose changes it carries, and apps/server answers 401
 *   unless that's who the session belongs to (decision 0121);
 * - anything else (a 400, a results list that doesn't match) is retried a few times, then every change in the
 *   transaction goes to the list and the transaction completes.
 *
 * Unlike spikes/row-sync's first connector, nothing is dropped without a record.
 */
export type UploadTx = { crud: CrudEntry[]; transactionId?: number | undefined; complete: () => Promise<void> };
export type UploadDb = { getNextCrudTransaction: () => Promise<UploadTx | null> };

/** Whose session it is, after a 401: false only when apps/server says it's gone, and true when it can't say whose. */
export type SignedIn = () => Promise<string | boolean>;

export type UploaderOptions = {
  origin: string;
  installId: string;
  /** Whose changes these are. */
  userId: string;
  fetcher?: typeof fetch;
  signedIn: SignedIn;
  onSignedOut: OnSignedOut;
  /** Records refused changes, before the transaction completes. */
  record: (entries: Unsaved[]) => Promise<void>;
  /** Tries before a request the server won't take is given up on. */
  maxBadAttempts?: number;
  now?: () => number;
};

export type UploadResult = { opId: string; status: string; originalStatus?: string; reason?: string };

/** The header naming whose changes an upload carries. In a header, not the body, so a server that doesn't know it ignores it. */
export const CHANGES_BY = "x-changes-by";

/** Thrown to make PowerSync try again later; the queue keeps the transaction. */
export class RetryLater extends Error {
  override name = "RetryLater";
}

/** The change's opId, from the `_metadata` the write set; null if it has none. */
export function opIdOf(metadata: string | undefined): string | null {
  if (metadata === undefined) return null;
  try {
    const value = JSON.parse(metadata) as { opId?: unknown } | null;
    return typeof value?.opId === "string" && value.opId !== "" ? value.opId : null;
  } catch {
    return null;
  }
}

/** True when `results` holds one well-formed result for each opId and nothing else. */
export function coversAll(opIds: readonly string[], results: unknown): results is UploadResult[] {
  if (!Array.isArray(results)) return false;
  const want = new Set(opIds);
  for (const r of results) {
    const { opId, status } = (r ?? {}) as { opId?: unknown; status?: unknown };
    if (typeof opId !== "string" || typeof status !== "string" || !want.delete(opId)) return false;
  }
  return want.size === 0;
}

/** Whether a result means the change is on the server. Anything else, a status this app doesn't know included, is a refusal. */
export const saved = (r: UploadResult): boolean => r.status === "applied" || (r.status === "duplicate" && r.originalStatus === "applied");

/** What a change sends: all of it but who made a page, which the device notes for itself and the server takes from the session. */
function sent(c: CrudEntry): Record<string, unknown> {
  const { created_by: maker, ...rest } = c.opData ?? {};
  return c.table !== "page" || maker === undefined ? (c.opData ?? {}) : rest;
}

export function uploader({ origin, installId, userId, fetcher = gatedFetch, signedIn, onSignedOut, record, maxBadAttempts = 3, now = Date.now }: UploaderOptions) {
  // Bad answers for the transaction at the head of the queue; a new head starts again from none.
  let bad = { tx: undefined as number | undefined, tries: 0 };
  return async function uploadData(db: UploadDb): Promise<void> {
    const tx = await db.getNextCrudTransaction();
    if (tx === null) return;
    const ops = tx.crud.map((c) => ({ entry: c, opId: opIdOf(c.metadata) }));
    const at = new Date(now()).toISOString();
    const entry = (c: CrudEntry, opId: string, status: string, reason: string | null): Unsaved => ({
      id: opId,
      table: c.table,
      rowId: c.id,
      op: c.op,
      data: c.opData ?? {},
      status,
      reason,
      at,
    });
    // A change without an opId was written by a bug in this app, and the server would refuse the whole request: it
    // goes to the list (under an id of its own) so the rest of the queue moves on.
    const lost = ops.filter((o) => o.opId === null).map((o, i) => entry(o.entry, `no-op-id:${tx.transactionId ?? "x"}:${i}`, "rejected:invalid", "the change has no id"));
    const sendable = ops.filter((o): o is { entry: CrudEntry; opId: string } => o.opId !== null);
    if (sendable.length === 0) {
      await record(lost);
      return tx.complete();
    }
    const body = JSON.stringify({ installId, ops: sendable.map(({ entry: c }) => ({ op: c.op, table: c.table, id: c.id, data: sent(c), metadata: c.metadata })) });
    let response: Response;
    try {
      response = await fetcher(`${origin}/api/sync/upload`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", [CHANGES_BY]: encodeURIComponent(userId) }, body });
    } catch {
      throw new RetryLater("can't reach the server; will retry");
    }
    if (response.status === 401) {
      const who = await signedIn().catch(() => true);
      if (who === false) onSignedOut();
      else if (typeof who === "string" && who !== userId) onSignedOut(true);
      throw new RetryLater("signed out; the change waits on this device");
    }
    if (response.status >= 500) throw new RetryLater(`the server failed (${response.status}); will retry`);
    const results = response.status === 200 ? ((await response.json().catch(() => null)) as { results?: unknown } | null)?.results : undefined;
    const opIds = sendable.map((o) => o.opId);
    if (response.status !== 200 || !coversAll(opIds, results)) {
      if (bad.tx !== tx.transactionId) bad = { tx: tx.transactionId, tries: 0 };
      bad.tries += 1;
      if (bad.tries < maxBadAttempts) throw new RetryLater(`the server didn't take the changes (${response.status}); will retry`);
      bad = { tx: undefined, tries: 0 };
      const reason = response.status === 200 ? "the server's answer didn't cover every change" : `the server refused the request (${response.status})`;
      await record([...sendable.map((o) => entry(o.entry, o.opId, "rejected:request", reason)), ...lost]);
      return tx.complete();
    }
    bad = { tx: undefined, tries: 0 };
    const byId = new Map(results.map((r) => [r.opId, r]));
    const refused: Unsaved[] = [];
    for (const { entry: c, opId } of sendable) {
      const r = byId.get(opId)!;
      if (!saved(r)) refused.push(entry(c, opId, r.status === "duplicate" ? (r.originalStatus ?? "duplicate") : r.status, r.reason ?? null));
    }
    refused.push(...lost);
    if (refused.length > 0) await record(refused);
    return tx.complete();
  };
}

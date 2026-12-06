import type { AbstractPowerSyncDatabase, PowerSyncBackendConnector } from "@powersync/common";
import type { Result } from "./apply.ts";

/**
 * The plan's client connector (docs/design/m2-sync.md, "The client connector"). Nothing may sit at the
 * head of PowerSync's queue for ever, because a device with pending uploads never reaches the checkpoint
 * that removes revoked data:
 * - 200 whose results cover every opId exactly once: complete; rejected operations go to `couldntSave`.
 * - 5xx and network errors: keep queued; PowerSync retries with backoff.
 * - 401: keep queued and report it; the app checks the session.
 * - 400, or a 200 that doesn't cover every opId: retry a few times, then park the whole transaction in
 *   `couldntSave` and complete it, so the queue drains.
 */
export type Unsaved = { opId: string | null; table: string; id: string; reason: string };

export type ConnectorOptions = {
  serviceUrl: string;
  uploadUrl: string;
  installId: string;
  token: () => string;
  fetchImpl?: typeof fetch;
  /** Attempts for a 400 or an incomplete response before the transaction is parked. */
  maxBadAttempts?: number;
  onSignedOut?: () => void;
};

export type ContractConnector = PowerSyncBackendConnector & { couldntSave: Unsaved[]; signedOut: number };

const opIdOf = (metadata: string | undefined): string | null => {
  try {
    const id = (JSON.parse(metadata ?? "") as { opId?: unknown }).opId;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
};

/** True if `results` has exactly one entry per opId in `opIds`, and nothing else. */
export function coversAll(opIds: readonly string[], results: unknown): results is Result[] {
  if (!Array.isArray(results) || results.length !== opIds.length) return false;
  const want = new Set(opIds);
  for (const r of results) {
    const id = (r as { opId?: unknown } | null)?.opId;
    if (typeof id !== "string" || !want.delete(id)) return false;
  }
  return want.size === 0;
}

/** Statuses that mean the change is on the server. Anything else, including one we don't know, is a rejection. */
const SAVED = new Set(["applied"]);
const savedStatus = (r: Result): boolean => SAVED.has(r.status) || (r.status === "duplicate" && r.originalStatus !== undefined && SAVED.has(r.originalStatus));

export function contractConnector({ serviceUrl, uploadUrl, installId, token, fetchImpl = fetch, maxBadAttempts = 3, onSignedOut }: ConnectorOptions): ContractConnector {
  let badAttempts = 0;
  const connector: ContractConnector = {
    couldntSave: [],
    signedOut: 0,
    async fetchCredentials() {
      return { endpoint: serviceUrl, token: token() };
    },
    async uploadData(db: AbstractPowerSyncDatabase) {
      const tx = await db.getNextCrudTransaction();
      if (!tx) return;
      const ops = tx.crud.map((c) => ({ op: c.op, table: c.table, id: c.id, data: c.opData ?? {}, metadata: c.metadata, opId: opIdOf(c.metadata) }));
      const missing = ops.find((o) => o.opId === null);
      // A write without an opId is a bug in this app, not the user's data: keep it queued and loud.
      if (missing) throw new Error(`queued ${missing.table} ${missing.id} has no opId`);
      const res = await fetchImpl(uploadUrl, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token()}` },
        body: JSON.stringify({ installId, ops: ops.map(({ opId: _, ...o }) => o) }),
      });
      if (res.status === 401) {
        connector.signedOut += 1;
        onSignedOut?.();
        throw new Error("upload refused: signed out");
      }
      if (res.status >= 500) throw new Error(`upload failed with ${res.status}; will retry`);
      const body = res.status === 200 ? ((await res.json().catch(() => null)) as { results?: unknown } | null) : null;
      const opIds = ops.map((o) => o.opId!);
      if (res.status !== 200 || !coversAll(opIds, body?.results)) {
        badAttempts += 1;
        if (badAttempts < maxBadAttempts) throw new Error(`upload not accepted (${res.status}); will retry`);
        badAttempts = 0;
        for (const o of ops) connector.couldntSave.push({ opId: o.opId, table: o.table, id: o.id, reason: `request refused (${res.status})` });
        return tx.complete();
      }
      badAttempts = 0;
      const byId = new Map(body!.results.map((r) => [r.opId, r]));
      for (const o of ops) {
        const r = byId.get(o.opId!)!;
        if (!savedStatus(r)) connector.couldntSave.push({ opId: o.opId, table: o.table, id: o.id, reason: r.status === "duplicate" ? String(r.originalStatus) : r.status });
      }
      return tx.complete();
    },
  };
  return connector;
}

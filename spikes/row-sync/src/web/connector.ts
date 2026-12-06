import type { AbstractPowerSyncDatabase, PowerSyncBackendConnector } from "@powersync/common";

/**
 * The page's connector. Both services are reached on the page's own origin, through the preview server's proxy, as
 * the app's content security policy (`connect-src 'self'`) requires: PowerSync at `/powersync`, spike B's write
 * server at `/write`. A transaction completes only on a 200; anything else is retried. This is a measurement harness,
 * not the production connector, whose rules are in docs/design/m2-sync.md ("The client connector").
 */
export type ConnectorOptions = { origin: string; token: string; fetchImpl?: typeof fetch };

export function pageConnector({ origin, token, fetchImpl = fetch }: ConnectorOptions): PowerSyncBackendConnector {
  if (!/^https?:\/\/[^/]+$/.test(origin)) throw new RangeError("origin must be a scheme and host with no path");
  if (token === "") throw new RangeError("a token is required");
  return {
    async fetchCredentials() {
      return { endpoint: `${origin}/powersync`, token };
    },
    async uploadData(db: AbstractPowerSyncDatabase) {
      const tx = await db.getNextCrudTransaction();
      if (!tx) return;
      const ops = tx.crud.map((c) => ({ op: c.op, table: c.table, id: c.id, data: c.opData }));
      const res = await fetchImpl(`${origin}/write/upload`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ ops }),
      });
      if (res.status !== 200) throw new Error(`upload failed with ${res.status}; will retry`);
      await tx.complete();
    },
  };
}

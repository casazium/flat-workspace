import { sameRows, timed, until, type Backend, type RowPatch, type SyncClient } from "./engine.ts";
import { summarize, type Summary } from "@workspace/editor/stats";
import { openHighPriority, type Row } from "./seed.ts";

/**
 * Spike B's scenarios. Each runs against any engine through SyncClient/Backend, measures what the
 * spike reports, and throws on wrong behavior, so a fast but incorrect engine can't pass.
 */
export type MakeClient = (userId: string) => Promise<SyncClient>;

const ids = (rows: readonly Row[]) => rows.map((r) => r.id);

/**
 * Wait until the engine has caught up with Postgres for a user. Engines fed by logical replication can
 * report "first sync done" against a checkpoint taken before the latest writes, so benchmarks settle first.
 */
export async function settle(make: MakeClient, backend: Backend, userId: string, timeoutMs = 60_000): Promise<number> {
  const probe = await make(userId);
  try {
    const truth = await backend.rowsVisibleTo(userId);
    return await until(async () => sameRows(await probe.allRows(), truth), `${probe.engine} to catch up with Postgres for ${userId}`, timeoutMs);
  } finally {
    await probe.close();
  }
}

/** Fresh client to complete first copy, checked against Postgres. */
export async function initialSync(make: MakeClient, backend: Backend, userId: string, timeoutMs = 60_000) {
  const client = await make(userId);
  try {
    const { ms } = await timed(() => client.waitForInitialSync(timeoutMs));
    const [local, truth] = await Promise.all([client.allRows(), backend.rowsVisibleTo(userId)]);
    if (!sameRows(local, truth)) {
      throw new Error(`${client.engine}: ${userId} has ${local.length} rows after initial sync, Postgres says ${truth.length} (or contents differ)`);
    }
    return { ms, rows: local.length };
  } finally {
    await client.close();
  }
}

/** The 200 ms target: run the filtered, sorted view repeatedly; every result must match the reference. */
export async function queryLatency(client: SyncClient, backend: Backend, runs = 20): Promise<Summary & { resultRows: number }> {
  if (!Number.isInteger(runs) || runs < 1) throw new RangeError("runs must be a positive integer");
  const expected = ids(openHighPriority(await backend.rowsVisibleTo(client.userId)));
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const { ms, value } = await timed(() => client.openHighPriority());
    if (JSON.stringify(ids(value)) !== JSON.stringify(expected)) {
      throw new Error(`${client.engine}: query result differs from the reference (${value.length} vs ${expected.length} rows, or order)`);
    }
    samples.push(ms);
  }
  return { ...summarize(samples), resultRows: expected.length };
}

/** No row from a workspace the user doesn't belong to may ever reach the client. */
export async function permissionScope(client: SyncClient, backend: Backend): Promise<{ rows: number }> {
  const allowed = new Set((await backend.rowsVisibleTo(client.userId)).map((r) => r.workspace_id));
  const leaked = (await client.allRows()).filter((r) => !allowed.has(r.workspace_id));
  if (leaked.length > 0) {
    throw new Error(`${client.engine}: ${client.userId} received ${leaked.length} rows from workspaces they can't read (e.g. ${leaked[0]?.id})`);
  }
  return { rows: (await client.allRows()).length };
}

/** Removing a membership must remove that workspace's rows from the client. Restores the membership after. */
export async function revocation(client: SyncClient, backend: Backend, workspaceId: string, timeoutMs = 30_000) {
  const before = (await client.allRows()).filter((r) => r.workspace_id === workspaceId).length;
  if (before === 0) throw new Error(`${client.engine}: ${client.userId} has no ${workspaceId} rows to revoke`);
  await backend.removeMember(workspaceId, client.userId);
  try {
    const ms = await until(
      async () => (await client.allRows()).every((r) => r.workspace_id !== workspaceId),
      `${workspaceId} rows to leave ${client.userId}'s client`,
      timeoutMs,
    );
    return { ms, removedRows: before };
  } finally {
    await backend.addMember(workspaceId, client.userId);
  }
}

/** An edit made in Postgres directly must reach the client. */
export async function liveUpdate(client: SyncClient, backend: Backend, rowId: string, timeoutMs = 30_000) {
  const title = `live ${Date.now().toString(36)}`;
  await backend.updateRowDirect(rowId, { title });
  const ms = await until(async () => (await client.allRows()).some((r) => r.id === rowId && r.title === title), "the server edit on the client", timeoutMs);
  return { ms };
}

/** Edit while offline: queued locally, not on the server; after reconnecting it reaches Postgres. */
export async function offlineEdit(client: SyncClient, backend: Backend, rowId: string, timeoutMs = 30_000) {
  const patch: RowPatch = { title: `offline ${Date.now().toString(36)}` };
  await client.goOffline();
  await client.updateRow(rowId, patch);
  const local = (await client.allRows()).find((r) => r.id === rowId);
  if (local?.title !== patch.title) throw new Error(`${client.engine}: offline edit isn't visible locally`);
  if ((await client.pendingWrites()) < 1) throw new Error(`${client.engine}: offline edit isn't queued`);
  if ((await backend.row(rowId))?.title === patch.title) throw new Error(`${client.engine}: offline edit reached the server while offline`);
  // Time from the moment of reconnecting: some engines upload during goOnline() itself.
  const { ms } = await timed(async () => {
    await client.goOnline();
    await until(
      async () => (await backend.row(rowId))?.title === patch.title && (await client.pendingWrites()) === 0,
      "the offline edit to reach Postgres",
      timeoutMs,
    );
  });
  return { ms };
}

/**
 * Two users edit the same field of the same row while offline, then reconnect one after the other.
 * Everyone must converge on one value; which one wins is reported, not required.
 */
export async function offlineConflict(a: SyncClient, b: SyncClient, backend: Backend, rowId: string, timeoutMs = 30_000) {
  const tag = Date.now().toString(36);
  const fromA = `A ${tag}`;
  const fromB = `B ${tag}`;
  await a.goOffline();
  await b.goOffline();
  await a.updateRow(rowId, { title: fromA });
  await b.updateRow(rowId, { title: fromB });
  await a.goOnline();
  await until(async () => (await backend.row(rowId))?.title === fromA, "A's edit on the server", timeoutMs);
  let final: string | undefined;
  // Time from B reconnecting until everyone agrees, including any upload done inside goOnline().
  const { ms } = await timed(async () => {
    await b.goOnline();
    await until(
      async () => {
        const server = (await backend.row(rowId))?.title;
        const onA = (await a.allRows()).find((r) => r.id === rowId)?.title;
        const onB = (await b.allRows()).find((r) => r.id === rowId)?.title;
        final = server;
        return server !== undefined && server === onA && server === onB && (await a.pendingWrites()) === 0 && (await b.pendingWrites()) === 0;
      },
      "both clients and the server to agree",
      timeoutMs,
    );
  });
  if (final !== fromA && final !== fromB) throw new Error(`converged on "${final}", which neither client wrote`);
  return { ms, winner: final === fromB ? ("last writer" as const) : ("first writer" as const) };
}

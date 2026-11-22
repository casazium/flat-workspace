import pg from "pg";
import { round, summarize } from "@workspace/editor/stats";
import { connect, databaseUrl, seed } from "../db.ts";
import { PgBackend } from "../pg-backend.ts";
import { PowerSyncClient } from "../powersync.ts";
import { initialSync, liveUpdate, offlineConflict, offlineEdit, queryLatency, revocation, settle } from "../scenarios.ts";
import { startWriteServer } from "../writes.ts";

// Spike B benchmark against the local PowerSync service. Needs `docker compose up -d` in spikes/row-sync.
// Usage: node src/bench/bin.ts [runs] [rowsA]
const runs = Number(process.argv[2] ?? 10);
const rowsA = Number(process.argv[3] ?? 10_000);
const serviceUrl = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8089";

const client = await connect();
const pool = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
const backend = new PgBackend(client);
const writes = await startWriteServer(pool);
const opts = { serviceUrl, writeUrl: writes.url };
const make = (u: string) => PowerSyncClient.create(u, opts);
const ready = async (u: string) => {
  const c = await make(u);
  await c.waitForInitialSync(60_000);
  return c;
};

// SKIP_SEED=1 benchmarks the data already loaded, e.g. after seeding and running `docker compose run --rm powersync compact`.
if (!process.env["SKIP_SEED"]) await seed(client, { rowsA, rowsB: 2_000 });
for (const u of ["alice", "bob", "carol"]) await settle(make, backend, u);

const results: Record<string, number[]> = { initialSync: [], liveUpdate: [], offlineRoundTrip: [], conflictConverge: [], revocation: [] };
let query = { median: 0, p95: 0, resultRows: 0 };
for (let i = 0; i < runs; i++) {
  results["initialSync"]!.push((await initialSync(make, backend, "alice")).ms);
  const alice = await ready("alice");
  const bob = await ready("bob");
  if (i === 0) query = await queryLatency(alice, backend, 50);
  results["liveUpdate"]!.push((await liveUpdate(alice, backend, `db-a-r${100 + i}`)).ms);
  results["offlineRoundTrip"]!.push((await offlineEdit(alice, backend, `db-a-r${200 + i}`)).ms);
  results["conflictConverge"]!.push((await offlineConflict(alice, bob, backend, `db-a-r${300 + i}`)).ms);
  await alice.close();
  results["revocation"]!.push((await revocation(bob, backend, "ws-a")).ms);
  await bob.close();
  await settle(make, backend, "bob");
}

const line = (name: string, samples: number[]) => {
  const s = summarize(samples);
  return `| ${name} | ${round(s.median)} | ${round(s.p95)} |`;
};
console.log(`PowerSync, ${rowsA} rows in ws-a, ${runs} runs, Node ${process.version}, ${process.platform} ${process.arch}`);
console.log("| Measure | Median (ms) | p95 (ms) |\n| --- | --- | --- |");
console.log(`| Filter + sort view (${query.resultRows} rows, 50 runs) | ${round(query.median)} | ${round(query.p95)} |`);
console.log(line(`Initial sync, ${rowsA} rows`, results["initialSync"]!));
console.log(line("Postgres edit reaches the client", results["liveUpdate"]!));
console.log(line("Offline edit reaches Postgres after reconnect", results["offlineRoundTrip"]!));
console.log(line("Offline conflict converges", results["conflictConverge"]!));
console.log(line(`Revocation removes ${rowsA} rows`, results["revocation"]!));

writes.server.close();
await pool.end();
await client.end();
process.exit(0);

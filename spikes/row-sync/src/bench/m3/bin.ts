import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { connect, databaseUrl, seed } from "../../db.ts";
import { DatabaseClient } from "../../m3/client.ts";
import { startDatabaseServer } from "../../m3/server.ts";
import { benchFirstSync } from "../../m3/timing.ts";
import { ensureM3Schema, resetM3 } from "../../m3/world.ts";

// First sync of one database of ten properties: node src/bench/m3/bin.ts [rows...] (default 10,000 and the 50,000 cap).
// Uses POWERSYNC_URL (default the spike's, :8089) and DATABASE_URL, and resets the spike's tables. After each size's
// warm-up it compacts PowerSync's storage, as production's job would: the spike's tests leave over a million operations
// of churn behind, which a new device would otherwise download (spike log, section 10). The spike's service is compacted
// with `docker compose run powersync compact`; another service's storage database can be named in PS_COMPACT_STORAGE.
const db = await connect();
const pool = new pg.Pool({ connectionString: databaseUrl(), max: 4 });
const http = await startDatabaseServer(pool);
await ensureM3Schema(db);
await seed(db, { rowsA: 0, rowsB: 0 });
const sizes = process.argv.slice(2).map(Number);
const dir = fileURLToPath(new URL("../../../", import.meta.url));
const storage = process.env["PS_COMPACT_STORAGE"];
const compact = () => {
  const args = storage
    ? ["run", "--rm", "--network", "row-sync_default", "-e", "POWERSYNC_CONFIG_PATH=/config/service.yaml", "-e", "PS_DATA_SOURCE_URI=postgresql://powersync_role:ps-repl-local-only@postgres:5432/app",
       "-e", `PS_STORAGE_SOURCE_URI=postgresql://powersync_storage_user:ps-storage-local-only@postgres:5432/${storage}`, "-v", `${dir}powersync:/config:ro`, "journeyapps/powersync-service:1.32.4@sha256:4b6ea04c510abac8fd3854690cfa0445224cc8327afa3328b125e60adfc91a77", "compact"]
    : ["compose", "run", "--rm", "--no-deps", "powersync", "compact"];
  execFileSync("docker", args, { cwd: dir, stdio: "ignore" });
};
const open = () => DatabaseClient.open("alice", { serviceUrl: process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8089", uploadUrl: `${http.url}/sync/upload` });
await benchFirstSync({ db, open, sizes: sizes.length > 0 ? sizes : [10_000, 50_000], afterWarmUp: compact }).finally(async () => {
  await resetM3(db);
  http.server.close();
  await pool.end();
  await db.end();
});

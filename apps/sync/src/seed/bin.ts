import { newPool } from "@workspace/db";
import { readConfig } from "../config.ts";
import { seedWorkspace } from "./seed.ts";

/** pnpm --filter @workspace/sync seed <workspace-id>: fills an empty workspace with demo pages through a running sync service. */
const config = readConfig(process.env);
const workspaceId = process.argv[2];
if (workspaceId === undefined) {
  console.error("usage: seed <workspace-id>  (SEED_SYNC_URL defaults to this service's port on 127.0.0.1)");
  process.exit(2);
}
const pool = newPool(config.databaseUrl, 2);
try {
  const ids = await seedWorkspace({ pool, syncUrl: process.env["SEED_SYNC_URL"] ?? `ws://127.0.0.1:${config.port}`, tokenSecret: config.tokenSecret, workspaceId });
  console.log(`seeded ${ids.length} pages in ${workspaceId}`);
} catch (error) {
  console.error(`seed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}

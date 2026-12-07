import { newPool } from "@workspace/db";
import { readConfig } from "../config.ts";
import { seedWorkspace } from "./seed.ts";

/** pnpm --filter @workspace/sync seed <workspace-id>: fills an empty workspace with demo pages, straight into Postgres. */
const config = readConfig(process.env);
const workspaceId = process.argv[2];
if (workspaceId === undefined) {
  console.error("usage: seed <workspace-id>");
  process.exit(2);
}
const pool = newPool(config.databaseUrl, 2);
try {
  const ids = await seedWorkspace({ pool, workspaceId });
  console.log(`seeded ${ids.length} pages in ${workspaceId}`);
} catch (error) {
  console.error(`seed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}

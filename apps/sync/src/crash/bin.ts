import { startPageServer } from "../server.ts";
import { DEV_SECRET } from "@workspace/tokens";
import { newPool } from "../store.ts";

// A page server in its own process, so tests can kill it with SIGKILL. HOLD_WRITES=1 never finishes a write,
// so edits are applied and broadcast but never reach Postgres.
// The test passes DATABASE_URL for a database it has already migrated.
const pool = newPool();
const holdWrites = process.env["HOLD_WRITES"] === "1";
const server = await startPageServer({
  pool,
  tokenSecret: DEV_SECRET,
  access: () => "edit",
  port: Number(process.env["PORT"] ?? 0),
  ...(holdWrites ? { appendRow: () => new Promise<number>(() => {}) } : {}),
});
console.log(`listening ${server.port}`);

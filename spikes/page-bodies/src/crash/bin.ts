import { startPageServer } from "../server.ts";
import { migrate, newPool } from "../store.ts";

// A page server in its own process, so tests can kill it with SIGKILL. HOLD_WRITES=1 never finishes a write,
// so edits are applied and broadcast but never reach Postgres.
const pool = newPool();
await migrate(pool);
const holdWrites = process.env["HOLD_WRITES"] === "1";
const server = await startPageServer({
  pool,
  access: () => "edit",
  port: Number(process.env["PORT"] ?? 0),
  ...(holdWrites ? { appendRow: () => new Promise<number>(() => {}) } : {}),
});
console.log(`listening ${server.port}`);

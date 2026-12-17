import { migrate, newPool } from "@workspace/db";
import { runMode } from "@workspace/tokens";
import { linkViewAccess, memberAccess, memberIsGuest } from "./access.ts";
import { readConfig } from "./config.ts";
import { startPageServer } from "./server.ts";

/** The page-body service. Settings come from the environment (see config.ts). */
runMode(process.env); // NODE_ENV must say the mode, or the service would run with the development secret (M7 PR 6)
const config = readConfig(process.env);
const pool = newPool(config.databaseUrl);
if (config.migrate) await migrate(pool);
const server = await startPageServer({
  pool,
  tokenSecret: config.tokenSecret,
  access: memberAccess(pool),
  // Read-only links' viewers (M2 PR 12b).
  linkAccess: linkViewAccess(pool),
  isGuest: memberIsGuest(pool),
  port: config.port,
  address: config.host,
});
console.log(`sync: listening on ${config.host}:${server.port}${config.production ? "" : " (development)"}`);

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`sync: ${signal}, finishing writes`);
  await server.stop();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

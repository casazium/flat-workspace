import { migrate, newPool } from "@workspace/db";
import { buildApp } from "./app.ts";
import { readConfig } from "./config.ts";

/** The API server. Settings come from the environment (see config.ts). */
const config = readConfig(process.env);
const pool = newPool(config.databaseUrl);
if (config.migrate) await migrate(pool);
const app = buildApp({ pool, tokenSecret: config.tokenSecret, production: config.production, logger: true });
await app.listen({ host: config.host, port: config.port });
console.log(`server: listening on http://${config.host}:${config.port}${config.production ? "" : " (development)"}`);

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`server: ${signal}, closing`);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

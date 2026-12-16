import { migrate, newPool } from "@workspace/db";
import { readConfig } from "../config.ts";
import { runAdmin } from "./admin.ts";

const config = readConfig(process.env);
const pool = newPool(config.databaseUrl, 1);
if (config.migrate) await migrate(pool);
try {
  process.exitCode = await runAdmin(process.argv.slice(2), pool, config.publicUrl, (line) => console.log(line), config.storageQuotaBytes);
} finally {
  await pool.end();
}

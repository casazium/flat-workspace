import { migrate, newPool } from "@workspace/db";
import { runMode } from "@workspace/tokens";
import { DiskFiles } from "../attachments/files.ts";
import { readConfig } from "../config.ts";
import { stripeApi } from "../stripe/api.ts";
import { createBilling } from "../stripe/billing.ts";
import { runAdmin } from "./admin.ts";

runMode(process.env); // NODE_ENV must say the mode, or the service would run with the development secret (M7 PR 6)
const config = readConfig(process.env);
const pool = newPool(config.databaseUrl, 1);
if (config.migrate) await migrate(pool);
try {
  const stripe = config.stripe === null ? null : stripeApi(config.stripe);
  const billing = stripe === null ? null : { stripe, billing: createBilling({ pool, stripe, publicUrl: config.publicUrl, freeStorageBytes: config.storageQuotaBytes }) };
  const backups = { files: new DiskFiles(config.attachmentsDir), walLimitBytes: config.backups.walLimitBytes };
  process.exitCode = await runAdmin(process.argv.slice(2), pool, config.publicUrl, (line) => console.log(line), config.storageQuotaBytes, billing, backups);
} finally {
  await pool.end();
}

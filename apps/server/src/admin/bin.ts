import { migrate, newPool } from "@workspace/db";
import { runMode } from "@workspace/tokens";
import { DiskFiles } from "../attachments/files.ts";
import { readConfig } from "../config.ts";
import { fileTransport, postmarkTransport } from "../mail.ts";
import { counted } from "../mail-limit.ts";
import { stripeApi } from "../stripe/api.ts";
import { createBilling } from "../stripe/billing.ts";
import { runAdmin } from "./admin.ts";

runMode(process.env); // NODE_ENV must say the mode, or the service would run with the development secret (M7 PR 6)
const config = readConfig(process.env);
// An export stopped partway deletes what it had read; every other command just stops.
const stop = new AbortController();
if (process.argv[2] === "export") for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
const pool = newPool(config.databaseUrl, 1);
// Emails are counted through a connection of its own: `tell-owners` holds the other one for as long as it runs.
const counts = newPool(config.databaseUrl, 1);
if (config.migrate) await migrate(pool);
try {
  const stripe = config.stripe === null ? null : stripeApi(config.stripe);
  const billing = stripe === null ? null : { stripe, billing: createBilling({ pool, stripe, publicUrl: config.publicUrl, freeStorageBytes: config.storageQuotaBytes }) };
  const backups = { files: new DiskFiles(config.attachmentsDir), walLimitBytes: config.backups.walLimitBytes };
  // The sign-in transport, for `tell-owners` (M7 PR 7): Postmark's transactional stream, never the notification one.
  const uncounted = config.mail.kind === "postmark" ? postmarkTransport(config.mail) : config.mail.kind === "file" ? fileTransport(config.mail.path) : null;
  const transport = uncounted === null ? null : counted(uncounted, "other", counts);
  const tell = { transport, restoreOnly: config.backups.restoreOnly };
  process.exitCode = await runAdmin(process.argv.slice(2), pool, config.publicUrl, (line) => console.log(line), config.storageQuotaBytes, billing, backups, tell, { scanned: config.clamd !== null, signal: stop.signal }, config.removedFiles && !config.backups.restoreOnly);
} finally {
  await Promise.all([pool.end(), counts.end()]);
}

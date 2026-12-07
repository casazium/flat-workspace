import { migrate, newPool } from "@workspace/db";
import { buildApp } from "./app.ts";
import { readConfig } from "./config.ts";
import { fileTransport, postmarkTransport } from "./mail.ts";
import { pruneLedger } from "./upload/apply.ts";

/** The API server. Settings come from the environment (see config.ts). */
const config = readConfig(process.env);
const pool = newPool(config.databaseUrl);
if (config.migrate) await migrate(pool);
const mail = config.mail.kind === "postmark" ? postmarkTransport(config.mail) : config.mail.kind === "file" ? fileTransport(config.mail.path) : null;
if (config.mail.kind === "file") console.log(`server: sign-in codes are written to ${config.mail.path}`);
if (config.google === null) console.log("server: Google sign-in is off (no GOOGLE_CLIENT_ID)");
if (config.mail.kind === "off") console.warn("server: sign-in mail is off (no POSTMARK_SERVER_TOKEN); accounts can't sign in by code");
const app = buildApp({
  pool,
  tokenSecret: config.tokenSecret,
  production: config.production,
  logger: true,
  publicUrl: config.publicUrl,
  authSecret: config.authSecret,
  ipHeader: config.ipHeader,
  mail,
  google: config.google,
});
await app.listen({ host: config.host, port: config.port });
console.log(`server: listening on http://${config.host}:${config.port}${config.production ? "" : " (development)"}`);

// The write ledger keeps entries LEDGER_DAYS; old ones are deleted at start and then daily. Several servers may do
// this at once harmlessly: each deletes in small batches.
const prune = () =>
  pruneLedger(pool).then(
    (n) => n > 0 && console.log(`server: pruned ${n} old ledger entries`),
    (error: unknown) => console.error("server: pruning the ledger failed", error),
  );
void prune();
const pruning = setInterval(() => void prune(), 24 * 60 * 60 * 1000);
pruning.unref();

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`server: ${signal}, closing`);
  clearInterval(pruning);
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

import { AGENT_ACTION_DAYS, pruneAgentActions } from "./agent/activity.ts";
import { pruneTokens } from "./tokens/tokens.ts";
import { pruneClients } from "./oauth/clients.ts";
import { pruneGrants } from "./oauth/grants.ts";
import { sweep as sweepAi } from "./ai/meter.ts";
import { migrate, newPool } from "@workspace/db";
import { runMode } from "@workspace/tokens";
import { buildApp } from "./app.ts";
import { BACKUP_RUN_KEEP_DAYS, pruneBackupRuns, watchBackups } from "./backups/watch.ts";
import { fileDeletable, MAX_ATTACHMENT_BYTES, UNUSED_KEEP_DAYS } from "./attachments/attachments.ts";
import { startRemovedFiles } from "./attachments/removed.ts";
import { startLooks } from "./attachments/shown.ts";
import { DiskFiles } from "./attachments/files.ts";
import { clamd } from "./scan/clamd.ts";
import { startRescan } from "./scan/rescan.ts";
import { PROBE_TIMEOUT_MS, scanning, SCANNING_OFF } from "./scan/scanning.ts";
import { requestCompaction, startStorageJobs } from "./compaction.ts";
import { ANSWER_WITHIN_MS, watchSync } from "./sync-watch.ts";
import { readConfig } from "./config.ts";
import { ExportFiles } from "./exports/files.ts";
import { ExportRunner } from "./exports/runner.ts";
import { RawFiles } from "./imports/raw.ts";
import { ImportRunner, sweepImports } from "./imports/runner.ts";
import { fileTransport, postmarkTransport } from "./mail.ts";
import { counted, mailStatus, watchMail } from "./mail-limit.ts";
import { startDelivery } from "./notification-delivery.ts";
import { startIndexer } from "./search/indexer.ts";
import { startNotificationMail } from "./notification-mail.ts";
import { slackApi } from "./slack/api.ts";
import { slackChannel } from "./slack/messages.ts";
import { refreshMissingGraphStatus } from "./graph-status.ts";
import { purgeDeletedWorkspaces, WORKSPACE_KEEP_DAYS } from "./deletion/deletion.ts";
import { PRIVATE_KEEP_DAYS, purgeRemovedPrivate } from "./private.ts";
import { pruneLeftovers } from "./leftovers.ts";
import { syncBodies } from "./imports/bodies.ts";
import { pruneHistory } from "@workspace/sync/history";
import { endComps, planNotices } from "./plans/plans.ts";
import { stripeApi } from "./stripe/api.ts";
import { createBilling, pruneStripeEvents } from "./stripe/billing.ts";
import { DELETION_DAYS, pruneDeletions } from "./trash/trash.ts";
import { pruneLedger } from "./upload/apply.ts";
import { pruneNotifications } from "./upload/notifications.ts";
import { join } from "node:path";

/** The API server. Settings come from the environment (see config.ts). */
runMode(process.env); // NODE_ENV must say the mode, or the service would run with the development secret (M7 PR 6)
const config = readConfig(process.env);
const pool = newPool(config.databaseUrl);
if (config.migrate) await migrate(pool);
const transport = config.mail.kind === "postmark" ? postmarkTransport(config.mail) : config.mail.kind === "file" ? fileTransport(config.mail.path) : null;
// Every email is counted by what it is for (decision 0139): sign-in codes, notifications, and the rest.
const mail = transport === null ? null : counted(transport, "code", pool);
const otherMail = transport === null ? null : counted(transport, "other", pool);
if (config.mail.kind === "file") console.log(`server: sign-in codes are written to ${config.mail.path}`);
// Email about unread notifications (M5 PR 3): through a Postmark stream of its own, so it can't hold up sign-in codes.
const notificationTransport = config.mail.kind === "postmark" ? (config.notificationStream === null ? null : postmarkTransport({ ...config.mail, stream: config.notificationStream })) : transport;
const notificationMail = notificationTransport === null ? null : counted(notificationTransport, "notification", pool);
// Email to owners about their plan is sent once and never tried again, so it isn't held back near the limit.
const planMail = notificationTransport === null ? null : counted(notificationTransport, "other", pool);
if (config.mail.kind === "postmark" && notificationMail === null) console.log("server: email about unread notifications is off (no POSTMARK_NOTIFICATION_STREAM)");
// Slack (M5 PR 5): direct messages about the same, to workspaces whose owners or admins connected it.
const slack = config.slack === null ? null : { api: slackApi(config.slack), key: config.slack.tokenKey };
if (slack === null) console.log("server: Slack is off (no SLACK_CLIENT_ID)");
if (config.google === null) console.log("server: Google sign-in is off (no GOOGLE_CLIENT_ID)");
// PowerSync's storage, measured and defragmented around its nightly compaction (compaction.ts), when it's given.
const storagePool = config.powersyncStorageUrl === null ? null : newPool(config.powersyncStorageUrl, 2);
// After bulk writes to databases, the server asks the compactor to run by writing a file the two share (M3 PR 2).
const compactFile = config.compactRequestFile;
const storageJobs =
  storagePool === null ? null : startStorageJobs(pool, storagePool, compactFile === null ? {} : { compact: () => requestCompaction(compactFile) });
if (storageJobs === null) console.log("server: PowerSync's storage isn't measured (no POWERSYNC_STORAGE_URL)");
// Attachments' bytes (M4 PR 1), on the deployment's volume.
const files = new DiskFiles(config.attachmentsDir);
if (!config.production) console.log(`server: attachments are kept in ${config.attachmentsDir}`);
// Files are checked for malware by clamd in its own container (M7 PR 6c; decision 0097), reached only over its socket.
const scanner = config.clamd === null ? null : clamd(config.clamd);
const scanLog = {
  info: (m: string) => console.log(`server: ${m}`),
  warn: (m: string) => console.warn(`server: ${m}`),
  error: (m: string, e?: unknown) => console.error(`server: ${m}`, e ?? ""),
};
// Probes have a client of their own with a short timeout, so a hung clamd shows as down within seconds.
const prober = config.clamd === null ? null : clamd({ ...config.clamd, timeoutMs: PROBE_TIMEOUT_MS });
const malware = scanner === null || prober === null ? SCANNING_OFF : scanning(scanner, { log: scanLog, prober });
if (scanner === null) console.warn("server: files aren't checked for malware (MALWARE_SCAN=off, or no CLAMD_ADDRESS)");
malware.start();
const stopRescan = scanner === null ? async () => {} : startRescan(pool, files, scanner, { log: scanLog });
// Import jobs (M4 PR 2): uploads beside the attachments, on the same volume, run in this process.
// Page bodies are replaced through apps/sync, as the person asking: by re-imports (decision 0063) and restores (0068).
const bodies = syncBodies({ url: config.syncUrl, secret: config.tokenSecret });
const raw = new RawFiles(join(config.attachmentsDir, "imports"));
const runner = new ImportRunner({
  pool,
  raw,
  files,
  quotaBytes: config.storageQuotaBytes,
  onRowsWritten: (rows) => storageJobs?.rowsWritten(rows),
  bodies,
  scanning: malware,
  found: (f) => console.warn(`server: an imported file holds malware (${f.signature}); left out (workspace ${f.workspaceId}, file ${f.hash}, import ${f.jobId})`),
  log: (message, error) => console.error(`server: ${message}`, error ?? ""),
});
// Whole-workspace exports (decision 0120), in a folder of their own beside the attachments, which backups leave out.
const exportFiles = new ExportFiles(join(config.attachmentsDir, "exports"));
const exportRunner = new ExportRunner({ pool, exports: exportFiles, files, scanned: malware.on, log: (message, error) => console.error(`server: ${message}`, error ?? "") });
if (config.ai.managedKey === null && !config.ai.standin) console.log("server: managed AI is off (no AI_ANTHROPIC_KEY)");
if (config.ai.keyKey === null) console.log("server: workspaces can't save their own AI keys (no AI_KEY_KEY)");
if (config.ai.standin) console.warn("server: AI answers from the stand-in provider (AI_STANDIN=on), for tests");
if (config.mail.kind === "off") console.warn("server: sign-in mail is off (no POSTMARK_SERVER_TOKEN); accounts can't sign in by code");
// Stripe (M7 PR 2; decision 0089). Its alerts go to BILLING_ALERT_EMAIL through the sign-in mail, or only to the log.
const stripe = config.stripe === null ? null : stripeApi(config.stripe);
const alertTo = config.stripe?.alertEmail ?? null;
const billing =
  stripe === null
    ? null
    : createBilling({
        pool,
        stripe,
        publicUrl: config.publicUrl,
        freeStorageBytes: config.storageQuotaBytes,
        ...(alertTo === null || otherMail === null ? {} : { alert: (subject: string, text: string) => otherMail.send({ to: alertTo, subject: `Billing: ${subject}`, text }) }),
      });
if (stripe === null) console.log("server: billing is off (no STRIPE_SECRET_KEY)");
else if (config.stripe!.url !== "https://api.stripe.com") console.warn(`server: Stripe calls go to the stand-in at ${config.stripe!.url}, for tests`);
// Backups (M7 PR 5; decision 0093): the operator is emailed when one is missed or archiving fails.
const alertEmail = config.backups.alertEmail;
const backupWatch =
  alertEmail === null
    ? null
    : watchBackups({
        pool,
        walLimitBytes: config.backups.walLimitBytes,
        send: async (subject, text) => {
          if (otherMail === null) return console.error(`server: backups: ${subject} (no mail to tell ${alertEmail} by)\n${text}`);
          await otherMail.send({ to: alertEmail, subject: `Backups: ${subject}`, text });
        },
      });
if (backupWatch === null) console.log("server: backups aren't watched (no BACKUP_ALERT_EMAIL)");
backupWatch?.start();
// Email's own limit, and codes the provider refuses (decision 0139).
const mailAlertTo = config.mailAlertEmail;
const mailWatch =
  mailAlertTo === null || otherMail === null ? null : watchMail({ pool, limit: config.mailLimit, send: (subject, text) => otherMail.send({ to: mailAlertTo, subject: `Email: ${subject}`, text }) });
if (mailWatch === null) console.log("server: nobody is told when email runs out or a sign-in code is refused (no MAIL_ALERT_EMAIL, or sign-in mail is off)");
if (config.mailLimit === null) console.log("server: emails are counted without a limit (no MAIL_LIMIT)");
mailWatch?.start();
// Whether changes to rows still reach devices (decision 0186).
// Connections of its own: the nightly measure can hold the storage pool's for longer than a stall takes to tell.
const syncPool = config.powersyncStorageUrl === null ? null : newPool(config.powersyncStorageUrl, 2, ANSWER_WITHIN_MS);
const syncWatch =
  syncPool === null
    ? null
    : watchSync({
        pool,
        storage: syncPool,
        send: mailAlertTo === null || otherMail === null ? null : (subject, text) => otherMail.send({ to: mailAlertTo, subject: `Sync: ${subject}`, text }),
      });
if (syncWatch === null) console.log("server: nothing watches whether row sync moves (no POWERSYNC_STORAGE_URL)");
else if (mailAlertTo === null || otherMail === null) console.log("server: nobody is emailed when row sync stops (no MAIL_ALERT_EMAIL, or sign-in mail is off)");
syncWatch?.start();
// Whether files no page or kept version shows are deleted (decision 0151).
const removedFilesOn = config.removedFiles && !config.backups.restoreOnly;
const app = buildApp({
  pool,
  tokenSecret: config.tokenSecret,
  powersyncSecret: config.powersyncSecret,
  production: config.production,
  logger: true,
  publicUrl: config.publicUrl,
  authSecret: config.authSecret,
  ipHeader: config.ipHeader,
  mail,
  mailWatch: mailWatch === null || mailAlertTo === null ? null : { email: mailAlertTo, status: () => mailStatus(pool, config.mailLimit) },
  google: config.google,
  removedFiles: removedFilesOn,
  storageHealth: () => storageJobs?.latest() ?? null,
  syncStatus: () => syncWatch?.status() ?? null,
  onRowsWritten: (rows) => storageJobs?.rowsWritten(rows),
  files,
  newWorkspaces: config.newWorkspaces,
  attachmentLimits: { maxBytes: MAX_ATTACHMENT_BYTES, quotaBytes: config.storageQuotaBytes },
  imports: { raw, runner },
  exports: { files: exportFiles, runner: exportRunner },
  bodies,
  slack,
  billing: stripe === null || billing === null ? null : { stripe, billing },
  linkPreviews: { enabled: config.linkPreviews },
  securityContact: config.securityContact,
  ai: { config: config.ai },
  scanning: malware,
});
await app.listen({ host: config.host, port: config.port });
// Jobs a stopped server left reading or writing are taken up again.
runner.start();
exportRunner.start();
const telling = { pool, publicUrl: config.publicUrl, log: (message: string) => console.error(`server: ${message}`) };
const tellEveryMs = config.notificationMailEveryS * 1000;
const notifiers = [
  ...(notificationMail === null ? [] : [startNotificationMail({ ...telling, mail: notificationMail, secret: config.authSecret, limit: config.mailLimit }, tellEveryMs)]),
  ...(slack === null ? [] : [startDelivery(telling, slackChannel({ pool, ...slack }), tellEveryMs)]),
];
// Search's index (M1b PR 2): pages read as they change, and caught up after an update.
const indexer = startIndexer({ pool, log: (message) => console.error(`server: ${message}`) });
// Which pages show the files whose own page is in the trash or gone (decision 0159). It deletes nothing, so it runs
// whether or not removed files are deleted.
const looks = startLooks({ pool, log: (message) => console.error(`server: ${message}`) });
// Files no page or kept version shows any more (decision 0151). First an hour from now, so a restored database can be
// looked at, or this turned off, before anything is counted.
const removedFiles = removedFilesOn
  ? startRemovedFiles({
      pool,
      log: (message) => console.log(`server: ${message}`),
      // To whoever is told of the backups: both are the server's own upkeep.
      ...(alertEmail === null || otherMail === null ? {} : { tell: (subject: string, text: string) => otherMail.send({ to: alertEmail, subject: `Removed files: ${subject}`, text }) }),
    })
  : null;
if (removedFiles === null) console.log("server: removed files are kept, and still count toward storage (REMOVED_FILES is off, or BACKUP_MODE is restore-only)");
console.log(`server: listening on http://${config.host}:${config.port}${config.production ? "" : " (development)"}`);

// The write ledger keeps entries LEDGER_DAYS, and a removed member's Private pages are kept PRIVATE_KEEP_DAYS; older
// ones are deleted at start and then daily. Several servers may do this at once harmlessly: the ledger is deleted in
// small batches, and Private pages a workspace at a time under its access lock.
const prune = () =>
  Promise.all([
    pruneLedger(pool).then(
      (n) => n > 0 && console.log(`server: pruned ${n} old ledger entries`),
      (error: unknown) => console.error("server: pruning the ledger failed", error),
    ),
    pruneStripeEvents(pool).then(
      (n) => n > 0 && console.log(`server: forgot ${n} handled Stripe events`),
      (error: unknown) => console.error("server: forgetting old Stripe events failed", error),
    ),
    pruneNotifications(pool).then(
      (n) => n > 0 && console.log(`server: deleted ${n} old notifications`),
      (error: unknown) => console.error("server: deleting old notifications failed", error),
    ),
    // Plans (M7 PR 1; decision 0088), in order: comps that ended are recorded, so history is held from their end; owners
    // and admins are told of limits passed and of versions going within 14 days; then versions older than their
    // workspace's plan keeps, held 90 days after a plan drops, are deleted.
    // Each step runs whether or not the one before failed: a failed notice never keeps versions past their time.
    // Stripe first (M7 PR 2): every workspace's plan matched to its subscriptions, so a lost webhook is mended before
    // comps end and notices go.
    (billing === null ? Promise.resolve() : billing.checkAll())
      .then(
        (n) => n !== undefined && (n.changed + n.failed > 0) && console.log(`server: billing: checked ${n.checked} customers, ${n.changed} corrected, ${n.failed} failed`),
        (error: unknown) => console.error("server: billing: the nightly check failed", error),
      )
      // Workspaces deleted 30 days ago (M7 PR 4; decision 0092), after the check, which cancels what is still live and
      // puts unbilled managed AI on a final invoice: a workspace is held back until both are done.
      .then(() => purgeDeletedWorkspaces(pool))
      .then(
        (n) => {
          if (n.purged.length > 0) console.log(`server: purged ${n.purged.length} workspaces deleted over ${WORKSPACE_KEEP_DAYS} days ago`);
          for (const id of n.waiting) console.error(`server: deleted workspace ${id} is held back from its purge: its subscription is still live, or managed AI isn't billed yet`);
        },
        (error: unknown) => console.error("server: purging deleted workspaces failed", error),
      )
      .then(() => endComps(pool))
      .then(
        (n) => n > 0 && console.log(`server: ${n} comped plans ended`),
        (error: unknown) => console.error("server: ending comped plans failed", error),
      )
      .then(() => planNotices(pool, { freeStorageBytes: config.storageQuotaBytes, mail: planMail, publicUrl: config.publicUrl }))
      .then(
        (n) => n.told + n.cleared + n.failed > 0 && console.log(`server: plan notices: ${n.told} sent (${n.mailed} emails), ${n.cleared} cleared, ${n.failed} workspaces failed`),
        (error: unknown) => console.error("server: plan notices failed", error),
      )
      .then(() => pruneHistory(pool))
      .then(
        (n) => n > 0 && console.log(`server: deleted ${n} expired page versions`),
        (error: unknown) => console.error("server: deleting expired page versions failed", error),
      ),
    // Files no attachment has named for a week (their pages were deleted for good, or they were taken out of them; a restored database may still name
    // them), and abandoned uploads, a day after.
    files.sweep((workspaceId, hash, remove) => fileDeletable(pool, workspaceId, hash, { remove }), 24 * 60 * 60 * 1000).then(
      (n) => n > 0 && console.log(`server: deleted ${n} attachment files unused for ${UNUSED_KEEP_DAYS} days`),
      (error: unknown) => console.error("server: sweeping attachment files failed", error),
    ),
    // Imports left open for a week, uploads no open import owns, and ended imports' records after 30 days.
    sweepImports(pool, raw).then(
      (n) => n.expired + n.folders + n.records > 0 && console.log(`server: imports: ${n.expired} expired, ${n.folders} upload folders and ${n.records} old records deleted`),
      (error: unknown) => console.error("server: sweeping imports failed", error),
    ),
    // What agents did, after 90 days (decision 0081).
    pruneAgentActions(pool).then(
      (n) => n > 0 && console.log(`server: deleted ${n} agent actions past ${AGENT_ACTION_DAYS} days`),
      (error: unknown) => console.error("server: deleting old agent actions failed", error),
    ),
    // Who deleted which page for good, after 90 days (decision 0164).
    pruneDeletions(pool).then(
      (n) => n > 0 && console.log(`server: forgot ${n} deletions of pages past ${DELETION_DAYS} days`),
      (error: unknown) => console.error("server: forgetting old deletions failed", error),
    ),
    // Rate-limit counts older than an hour, and tokens that stopped working 90 days ago (decision 0083).
    pruneTokens(pool).then(
      (n) => n > 0 && console.log(`server: deleted ${n} old token rows and call counts`),
      (error: unknown) => console.error("server: deleting old tokens failed", error),
    ),
    // Connected apps' codes and tokens that can't be used any more, and registered clients nothing names (decision 0085).
    pruneGrants(pool)
      .then(async (n) => n + (await pruneClients(pool)))
      .then(
        (n) => n > 0 && console.log(`server: deleted ${n} old OAuth codes, tokens and clients`),
        (error: unknown) => console.error("server: deleting old OAuth rows failed", error),
      ),
    purgeRemovedPrivate(pool).then(
      (n) => n > 0 && console.log(`server: deleted ${n} Private pages of members removed over ${PRIVATE_KEEP_DAYS} days ago`),
      (error: unknown) => console.error("server: deleting removed members' Private pages failed", error),
    ),
    // Expired sessions after 30 days, lapsed sign-in codes and rate-limit counts (ours and Better Auth's) after a day, invite windows after 30 (decision 0108).
    pruneLeftovers(pool).then(
      (n) => n.sessions + n.codes + n.limits + n.redemptions > 0 && console.log(`server: deleted ${n.sessions} expired sessions, ${n.codes} sign-in codes, ${n.limits} rate-limit counts and ${n.redemptions} invite windows`),
      (error: unknown) => console.error("server: deleting sign-in leftovers failed", error),
    ),
    pruneBackupRuns(pool).then(
      (n) => n > 0 && console.log(`server: deleted ${n} backup runs past ${BACKUP_RUN_KEEP_DAYS} days`),
      (error: unknown) => console.error("server: deleting old backup runs failed", error),
    ),
  ]);
void prune();
// Formulas made before the server kept their graph status (M3 PR 6c) get one at start; uploads keep it after that.
void refreshMissingGraphStatus(pool).then(
  (n) => n > 0 && console.log(`server: computed formulas' graph status in ${n} workspaces`),
  (error: unknown) => console.error("server: computing formulas' graph status failed", error),
);
const pruning = setInterval(() => void prune(), 24 * 60 * 60 * 1000);
pruning.unref();
// AI reservations a stopped server left unsettled are charged after fifteen minutes; usage past 13 months is deleted.
const aiSweep = setInterval(
  () =>
    void sweepAi(pool, new Date()).then(
      (n) => n.charged + n.deleted > 0 && console.log(`server: AI usage: ${n.charged} unsettled reservations charged, ${n.deleted} old rows deleted`),
      (error: unknown) => console.error("server: sweeping AI usage failed", error),
    ),
  60 * 1000,
);
aiSweep.unref();

let stopping = false;
const shutdown = async (signal: string) => {
  if (stopping) return;
  stopping = true;
  console.log(`server: ${signal}, closing`);
  clearInterval(pruning);
  clearInterval(aiSweep);
  storageJobs?.stop();
  malware.stop();
  // A rescan running stops after the file it is checking, and lets its database connection go.
  await stopRescan();
  await Promise.all([backupWatch?.stop(), mailWatch?.stop(), syncWatch?.stop()]);
  await Promise.all([runner.stop(), exportRunner.stop(), removedFiles?.stop(), looks.stop()]);
  await Promise.all([...notifiers.map((n) => n.stop()), indexer.stop()]);
  await app.close();
  await pool.end();
  await storagePool?.end();
  // Not waited for: it only reads, and one that hangs would hold the rest up.
  void syncPool?.end().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

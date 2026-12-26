import { markAllDue } from "../scan/rescan.ts";
import { ROLES, type Role } from "@workspace/access";
import { isPlanId, PLAN_IDS, PLAN_LIMITS, type PlanId } from "@workspace/schema/plans";
import type pg from "pg";
import { createInvite, ensureWorkspace, revokeInvite } from "../invites.ts";
import { DEFAULT_QUOTA_BYTES, UNUSED_KEEP_DAYS } from "../attachments/attachments.ts";
import { canGoFrom, checkStatus, deleteFile, filesWaiting, filesWaitingIn, RESTART_AFTER_MS, resetCounts, usesOf } from "../attachments/removed.ts";
import { COMP_MONTHS, planNotices, planOf, PlanError, setPlan } from "../plans/plans.ts";
import type { StripeApi } from "../stripe/api.ts";
import { BillingError, lookupKey, type Billing } from "../stripe/billing.ts";
import { ENDPOINT_EVENTS, WEBHOOK_PATH } from "../stripe/webhook.ts";
import { seedDemoDatabases } from "./demo-databases.ts";
import { deletedAt, DeletionRefusal, operatorDeleteWorkspace, restoreWorkspace, WORKSPACE_KEEP_DAYS } from "../deletion/deletion.ts";
import { legacyMembers, linkLegacy } from "./legacy.ts";
import { PRODUCT_NAME } from "../product.ts";
import type { DiskFiles } from "../attachments/files.ts";
import { checkFiles } from "../backups/check-files.ts";
import { backupProblems } from "../backups/watch.ts";
import { DEFAULT_WAL_ALERT_GB } from "../config.ts";
import { endSessionsOf } from "../sessions.ts";
import { exportAs } from "../exports/operator.ts";
import { tellOwners, type TellOptions } from "./restore-notice.ts";

/**
 * The operator's commands for invites:
 *   invite <workspace-id> <workspace name…> --role R [--days N] [--uses N]
 *       create the workspace if needed and print an invite link giving role R (owner, admin, member or guest), redeemed
 *       by a signed-in account. Only this command and existing owners can make someone an owner, so `--role owner` is
 *       how a workspace gets its first one. M1's invites without a role are gone (M2 PR 13a).
 *   revoke <invite-id>                                                stop an invite from being used
 *   legacy <workspace-id>                                             list M1's members, with the account each is linked to
 *   link-legacy <legacy-id> <account id or email>                     show an account's name in mentions of an M1 member
 *       The account must be, or have been, in the M1 member's workspace. Linking again replaces the link.
 *   seed-database <workspace-id>                                      add the demo Projects and Tasks databases (M3)
 *   plan <workspace-id> [free|starter|team|business] [--comped-until YYYY-MM-DD]
 *       show the workspace's plan, or set it by hand (M7 PR 1). A paid plan set here is comped, for COMP_MONTHS
 *       unless --comped-until says otherwise; free ends a comp. Owners and admins are told at once of any limit the
 *       workspace is now over. A workspace that pays through Stripe is changed there, not here.
 *   checkout <workspace-id> starter|team|business
 *       print a Stripe Checkout link for an owner to pay for the plan with (M7 PR 2), as for Business, which the plan
 *       screen doesn't sell (question 1). It expires after 24 hours, and a newer one replaces it.
 *   stripe-setup
 *       make or update, in the Stripe account the server's key is for, a product and monthly price for each paid plan
 *       and the customer portal's settings (M7 PR 2). Safe to run again. Prints the webhook endpoint to add.
 *   delete-workspace <workspace-id>
 *       delete a workspace as an owner would (M7 PR 4): everyone in it removed at once, its subscription cancelled, and
 *       everything purged after WORKSPACE_KEEP_DAYS. For a workspace with no owner to do it, such as one from M1.
 *   restore-workspace <workspace-id> [--force]
 *       undo a deletion within WORKSPACE_KEEP_DAYS: the memberships the deletion removed come back, and nobody else's.
 *       Invites stay revoked and the subscription stays cancelled: an owner buys again.
 *   backups
 *       each backup's last success and failure, and what the server would email the operator about now (M7 PR 5)
 *   check-files
 *       after a restore (deploy/restore.md): attachments whose file is missing, and files no attachment names
 *   unused-files [workspace-id] | unused-files --reset
 *       removed files waiting to be deleted (decision 0151): how many, their size and when the next can go, by
 *       workspace; or one workspace's, by id. It never says which page a file is from. --reset starts every count
 *       again, after a restore (deploy/restore.md).
 *   delete-file <workspace-id> <file-id> [--delete]
 *       say which pages and versions show a file and, with --delete, delete it now: for someone who must have it gone.
 *       It can't be undone.
 *   rescan
 *       after a restore: mark every file's malware verdict due, for tonight's rescan (M7 PR 6c)
 *   sign-out <email> | sign-out --all
 *       end one account's sessions, or everyone's (M7 PR 6b)
 *   tell-owners --restored-to <time> [--send]
 *       after a restore: email every workspace's owners and admins to check who has access, since changes after the
 *       moment are gone (M7 PR 7). Without --send it prints who would be told and the message. Refused while
 *       BACKUP_MODE is restore-only, and with mail off. Running it again sends only to those not yet told.
 *   export --as <account id or email> --by <your name> <workspace-id> <path>
 *       write the whole-workspace export that person would get to a new file only this user can read (decision 0120):
 *       what they can open, their own Private pages included, and nobody else's. Recorded with whose name `--by` gives.
 * The link carries the secret after `#`, so it never reaches a server log. Returns the process exit code.
 */
export const USAGE =
  "usage: admin invite <workspace-id> <workspace name…> --role owner|admin|member|guest [--days N] [--uses N] | admin revoke <invite-id> | admin legacy <workspace-id> | admin link-legacy <legacy-id> <account id or email> | admin seed-database <workspace-id> | admin plan <workspace-id> [free|starter|team|business] [--comped-until YYYY-MM-DD] | admin checkout <workspace-id> starter|team|business | admin stripe-setup | admin delete-workspace <workspace-id> | admin restore-workspace <workspace-id> [--force] | admin backups | admin check-files | admin unused-files [<workspace-id> | --reset] | admin delete-file <workspace-id> <file-id> [--delete] | admin rescan | admin sign-out <email> | admin sign-out --all | admin tell-owners --restored-to <time> [--send] | admin export --as <account id or email> --by <your name> <workspace-id> <path>";

/** Stripe, for `checkout` and `stripe-setup`; null when the server has no STRIPE_SECRET_KEY. */
export type AdminBilling = { stripe: StripeApi; billing: Billing } | null;
/** What the backup commands read: the attachments' folder, and the write-ahead log's limit. */
export type AdminBackups = { files: DiskFiles | null; walLimitBytes: number };
/** For `export`: whether this server checks files for malware, and what stops it partway, leaving nothing behind. */
export type AdminExports = { scanned: boolean; signal?: AbortSignal };

export async function runAdmin(
  argv: string[],
  pool: pg.Pool,
  publicUrl: string,
  print: (line: string) => void,
  freeStorageBytes = DEFAULT_QUOTA_BYTES,
  billing: AdminBilling = null,
  backups: AdminBackups = { files: null, walLimitBytes: DEFAULT_WAL_ALERT_GB * 1024 ** 3 },
  tell: TellOptions = { transport: null, restoreOnly: false },
  exporting: AdminExports = { scanned: false },
  /** Whether this server deletes removed files: REMOVED_FILES, and not while restoring. */
  removedFiles = true,
): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "tell-owners") return tellOwners(rest, pool, print, tell, USAGE);
  if (command === "backups" && rest.length === 0) {
    const { rows } = await pool.query<{ kind: string; ok: boolean; finished_at: Date; detail: string }>(
      "SELECT DISTINCT ON (kind, ok) kind, ok, finished_at, detail FROM meta.backup_run ORDER BY kind, ok, finished_at DESC",
    );
    if (rows.length === 0) print("no backup has run yet");
    for (const r of rows) print(`${r.kind.padEnd(16)} last ${r.ok ? "succeeded" : "failed   "} ${r.finished_at.toISOString()}${r.ok || r.detail === "" ? "" : `: ${r.detail}`}`);
    const problems = await backupProblems(pool, new Date(), { walLimitBytes: backups.walLimitBytes });
    print(problems.length === 0 ? "all well: nothing to tell the operator" : `${problems.length} to tell the operator:`);
    for (const p of problems) print(`- ${p.text}`);
    return problems.length === 0 ? 0 : 1;
  }
  if (command === "rescan" && rest.length === 0) {
    // After a database is restored (deploy/restore.md): verdicts from before a later finding mustn't outlive it.
    const marked = await markAllDue(pool);
    print(`${marked} file${marked === 1 ? "" : "s"} marked for the malware rescan; tonight's run takes files never scanned first, then these`);
    return 0;
  }
  if (command === "unused-files" && rest.length <= 1) return unusedFiles(rest[0], pool, print, removedFiles);
  if (command === "delete-file" && (rest.length === 2 || (rest.length === 3 && rest[2] === "--delete"))) return removeFile(rest[0]!, rest[1]!, rest.length === 3, pool, print);
  if (command === "check-files" && rest.length === 0) {
    if (backups.files === null) {
      print("no attachments folder: set ATTACHMENTS_DIR");
      return 1;
    }
    const check = await checkFiles(pool, backups.files);
    print(`${check.attachments} attachments, ${check.files} files`);
    for (const m of check.missing) print(`missing: ${m.workspaceId} ${m.hash} (${m.attachments} attachment${m.attachments === 1 ? "" : "s"})`);
    for (const u of check.unused) print(`unused:  ${u.workspaceId ?? `folder ${u.folder}, no workspace named`} ${u.hash}`);
    print(`${check.missing.length} missing, ${check.unused.length} unused`);
    return check.missing.length === 0 ? 0 : 1;
  }
  if (command === "export" && rest.length === 6 && rest[0] === "--as" && rest[2] === "--by") {
    const operator = rest[3]!.trim();
    if (operator === "" || operator.length > 200) {
      print("--by needs your name, of 1 to 200 characters");
      return 2;
    }
    if (backups.files === null) {
      print("no attachments folder: set ATTACHMENTS_DIR");
      return 1;
    }
    return exportAs(pool, [rest[1]!, rest[4]!, rest[5]!], print, { files: backups.files, operator, ...exporting });
  }
  if (command === "invite") {
    const options: { days?: number; maxUses?: number; role?: Role } = {};
    const words: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const word = rest[i]!;
      if (word === "--role") {
        const value = rest[++i];
        if (value === undefined || !(ROLES as readonly string[]).includes(value)) {
          print(`--role needs one of ${ROLES.join(", ")}`);
          return 2;
        }
        options.role = value as Role;
      } else if (word === "--days" || word === "--uses") {
        const value = rest[++i];
        if (value === undefined || !/^[0-9]+$/.test(value)) {
          print(`${word} needs a whole number`);
          return 2;
        }
        if (word === "--days") options.days = Number(value);
        else options.maxUses = Number(value);
      } else words.push(word);
    }
    const [workspaceId, ...name] = words;
    const role = options.role;
    if (workspaceId === undefined || name.length === 0 || role === undefined) {
      print(USAGE);
      return 2;
    }
    if ((await deletedAt(pool, workspaceId)) !== null) {
      print(`${workspaceId} is deleted: restore it first (admin restore-workspace)`);
      return 1;
    }
    const workspaceName = await ensureWorkspace(pool, workspaceId, name.join(" "));
    const invite = await createInvite(pool, workspaceId, { ...options, role });
    print(`workspace: ${workspaceId} (${workspaceName})`);
    print(`invite:    ${invite.id}, role ${role}, expires ${invite.expiresAt.toISOString()}${options.maxUses === undefined ? "" : `, ${options.maxUses} uses`}`);
    print(`link:      ${publicUrl}/invite#${invite.secret}`);
    return 0;
  }
  // Ends sessions (M7 PR 6b): one account's, after a lost device, or everyone's, after a suspected leak of cookies.
  if (command === "sign-out" && rest.length === 1 && (rest[0] === "--all" || rest[0]!.includes("@"))) {
    const all = rest[0] === "--all";
    const ended = await endSessionsOf(pool, all ? null : rest[0]!);
    if (!all && ended.sessions === 0) {
      print(`no sessions for ${rest[0]}`);
      return 1;
    }
    const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
    print(all ? `ended ${plural(ended.sessions, "session")} of ${plural(ended.accounts, "account")}` : `ended ${plural(ended.sessions, "session")} of ${rest[0]}`);
    return 0;
  }
  if (command === "revoke" && rest.length === 1) {
    const revoked = await revokeInvite(pool, rest[0]!);
    print(revoked ? `revoked ${rest[0]}` : `no active invite ${rest[0]}`);
    return revoked ? 0 : 1;
  }
  if (command === "legacy" && rest.length === 1) {
    const found = await legacyMembers(pool, rest[0]!);
    if (found.length === 0) print(`no M1 members in ${rest[0]}`);
    for (const m of found) print(`${m.id}  ${m.name}${m.accountId === null ? "" : `  -> ${m.accountName ?? "(no name)"} <${m.accountEmail}> (${m.accountId})`}`);
    return 0;
  }
  if (command === "link-legacy" && rest.length === 2) {
    const linked = await linkLegacy(pool, rest[0]!, rest[1]!);
    if (!linked.ok) {
      print(linked.reason);
      return 1;
    }
    const was = linked.previous === null || linked.previous === linked.accountId ? "" : ` (was ${linked.previous})`;
    print(`linked ${linked.id} (${linked.name}, ${linked.workspaceId}) to ${linked.accountName ?? "(no name)"} <${linked.accountEmail}> (${linked.accountId})${was}`);
    return 0;
  }
  if (command === "seed-database" && rest.length === 1) {
    if ((await deletedAt(pool, rest[0]!)) !== null) {
      print(`${rest[0]} is deleted: restore it first (admin restore-workspace)`);
      return 1;
    }
    try {
      const made = await seedDemoDatabases(pool, rest[0]!);
      print(`seeded the Projects (${made.projects}) and Tasks (${made.tasks}) databases in ${rest[0]}`);
      return 0;
    } catch (error) {
      if (!(error instanceof Error) || !/^(no workspace|workspace .* already has)/.test(error.message)) throw error;
      print(error.message);
      return 1;
    }
  }
  if (command === "plan" && rest.length >= 1) return plan(rest, pool, print, freeStorageBytes);
  if ((command === "delete-workspace" || command === "restore-workspace") && (rest.length === 1 || (command === "restore-workspace" && rest.length === 2 && rest[1] === "--force"))) {
    const workspaceId = rest[0]!;
    try {
      if (command === "delete-workspace") {
        const members = await operatorDeleteWorkspace(pool, workspaceId);
        print(`deleted ${workspaceId}: ${members.length} member${members.length === 1 ? "" : "s"} removed; purged after ${WORKSPACE_KEEP_DAYS} days unless restored`);
        if (billing !== null) {
          await billing.billing.endWorkspace(workspaceId).catch((error: unknown) => print(`cancelling its subscription failed (${error instanceof Error ? error.message : String(error)}); the nightly check retries`));
        }
      } else {
        const restored = await restoreWorkspace(pool, workspaceId, { force: rest[1] === "--force" });
        print(`restored ${workspaceId}, deleted ${restored.deletedAt.toISOString()}: ${restored.members} member${restored.members === 1 ? "" : "s"} back`);
        if (restored.members === 0) print(`nobody is in it: invite an owner next (admin invite ${workspaceId} <name> --role owner)`);
      }
      return 0;
    } catch (error) {
      if (!(error instanceof DeletionRefusal)) throw error;
      print(error.message);
      return 1;
    }
  }
  if ((command === "checkout" && rest.length === 2) || (command === "stripe-setup" && rest.length === 0)) {
    if (billing === null) {
      print("billing is off: set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET first");
      return 1;
    }
    return command === "checkout" ? checkout(rest as [string, string], pool, print, billing) : stripeSetup(publicUrl, print, billing);
  }
  print(USAGE);
  return 2;
}

const day = (at: Date) => at.toISOString().slice(0, 10);
const some = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** Whether so long has passed since a check that the next one starts the counts again, so no day can be named. */
const overdue = (checkedAt: Date) => Date.now() - checkedAt.getTime() > RESTART_AFTER_MS;
const RESTARTS = "not checked for over 2 days, so the counts start again at the next check";

async function unusedFiles(which: string | undefined, pool: pg.Pool, print: (line: string) => void, on: boolean): Promise<number> {
  if (which === "--reset") {
    print(`${some(await resetCounts(pool), "file")} set back to 0 days; the next check of each workspace starts its counts`);
    return 0;
  }
  if (!on) print("removed files aren't being checked or deleted here: REMOVED_FILES is off, or BACKUP_MODE is restore-only");
  if (which === undefined) {
    // First how the checks are going: with none ever made, nothing waits, which would look like all is well.
    const { workspaces, yet, behind } = await checkStatus(pool);
    print(`${some(workspaces, "workspace")} with files: ${workspaces - behind.length - yet} checked to the end in the last 2 days, ${behind.length} behind, ${yet} new and not checked yet`);
    for (const b of behind) print(`${b.workspaceId}: ${b.since === null ? "never checked to the end; the first check is an hour after the server starts, and its log says why if it fails" : `last checked to the end ${b.since.toISOString()}; the server's log says why`}`);
    const all = await filesWaiting(pool);
    if (all.length === 0) print("no removed files are waiting");
    for (const w of all) {
      const waiting = w.files - w.keptByHistory;
      const next = overdue(w.checkedAt) ? RESTARTS : waiting === 0 ? "page history shows all of them" : `the next can go from about ${day(canGoFrom(w.checksLeft, w.checkedAt))}, unless page history shows it`;
      print(`${w.workspaceId}: ${some(w.files, "file")}, ${some(w.bytes, "byte")} to come back; ${next}; checked ${w.checkedAt.toISOString()}`);
    }
    return 0;
  }
  if ((await pool.query("SELECT 1 FROM app.workspace WHERE id = $1", [which])).rowCount === 0) {
    print(`no workspace ${which}`);
    return 1;
  }
  const files = await filesWaitingIn(pool, which);
  if (files.length === 0) print(`no removed files are waiting in ${which}`);
  for (const f of files) {
    print(`${f.id}  ${some(f.size, "byte")}, on no page at ${some(f.days, "check")}${f.alone ? ", its own page deleted, so not counted toward storage" : ""}; ${overdue(f.checkedAt) ? RESTARTS : f.keptByHistory ? "page history shows it" : `can go from about ${day(canGoFrom(f.checksLeft, f.checkedAt))}, unless page history shows it`}`);
  }
  return 0;
}

async function removeFile(workspaceId: string, id: string, sure: boolean, pool: pg.Pool, print: (line: string) => void): Promise<number> {
  const uses = await usesOf(pool, workspaceId, id);
  if (uses === null) {
    print(`no file ${id} in ${workspaceId}`);
    return 1;
  }
  print(`${id}: ${some(uses.size, "byte")}, shown by ${some(uses.pages.length, "page")}${uses.pages.length === 0 ? "" : ` (${uses.pages.join(", ")})`} and ${some(uses.versions, "version")} in page history`);
  // The same bytes uploaded twice are kept once, so deleting this use leaves them for the other.
  if (uses.sameBytes > 0) print(`the same bytes are also ${uses.sameBytes === 1 ? "another file" : `${uses.sameBytes} other files`} here (${uses.sameBytes === 1 ? "find it" : "find them"} by content_hash in app.attachment): they stay until every one is deleted`);
  if (!sure) {
    print("nothing deleted: run it again with --delete to delete it now, which can't be undone. Wherever it is shown, the page will say it isn't available");
    return 0;
  }
  if (!(await deleteFile(pool, workspaceId, id))) {
    print("it was deleted meanwhile");
    return 1;
  }
  print("deleted: the server no longer gives it to anyone. Copies people downloaded, devices kept for use offline, or an export holds stay where they are");
  print(`write this down: restoring a backup from before ${new Date().toISOString()} brings it back, and it must then be deleted again (delete-file ${workspaceId} ${id} --delete)`);
  if (uses.sameBytes === 0) print(`its bytes leave the disk in ${UNUSED_KEEP_DAYS} to ${UNUSED_KEEP_DAYS + 2} days, and the backups up to 35 days after that`);
  return 0;
}

async function checkout([workspaceId, planName]: [string, string], pool: pg.Pool, print: (line: string) => void, { billing }: NonNullable<AdminBilling>): Promise<number> {
  if (!isPlanId(planName) || planName === "free") {
    print("a plan to pay for is one of starter, team, business");
    return 2;
  }
  const found = await pool.query<{ name: string }>("SELECT name FROM app.workspace WHERE id = $1", [workspaceId]);
  if (found.rowCount === 0) {
    print(`no workspace ${workspaceId}`);
    return 1;
  }
  try {
    const url = await billing.startCheckout(workspaceId, found.rows[0]!.name, planName, { operator: true });
    print(`Checkout for ${workspaceId} on ${PLAN_LIMITS[planName].name}, for one of its owners, valid 24 hours:`);
    print(url);
    return 0;
  } catch (error) {
    if (!(error instanceof BillingError)) throw error;
    print(error.message);
    // The portal doesn't offer Business (question 1), so a workspace that already pays moves to it in the dashboard.
    if (error.statusCode === 409) print(`To move it to ${PLAN_LIMITS[planName].name}, open its subscription in Stripe's dashboard and change the price to the one with lookup key ${lookupKey(planName)}; the plan follows within seconds, or at the nightly check.`);
    return 1;
  }
}

async function stripeSetup(publicUrl: string, print: (line: string) => void, { stripe }: NonNullable<AdminBilling>): Promise<number> {
  const prices: string[] = [];
  for (const id of ["starter", "team", "business"] as const) {
    const p = PLAN_LIMITS[id];
    // The product's name is what customers see on Checkout, invoices and the portal. Stripe keeps a product's name once
    // made, so a product made before the name changed keeps its old name until renamed in the dashboard.
    const { price, made } = await stripe.ensurePrice({ lookupKey: lookupKey(id), name: `${PRODUCT_NAME} ${p.name}`, monthlyCents: p.monthlyCents, plan: id });
    print(`${p.name}: ${made ? "made" : "already there"}, $${p.monthlyCents / 100} a month (${price}, lookup key ${lookupKey(id)})`);
    // Business is sold by link only, so the portal never offers to switch to it (question 1).
    if (id !== "business") prices.push(price);
  }
  const { configuration, made } = await stripe.ensurePortal(prices, `${publicUrl}/plan`);
  print(`Customer portal settings: ${made ? "made" : "updated"} (${configuration})`);
  print(`Now add a webhook endpoint in Stripe's dashboard, with snapshot events, at ${publicUrl}${WEBHOOK_PATH}`);
  print(`sending: ${ENDPOINT_EVENTS.join(", ")}`);
  print("and set its signing secret as STRIPE_WEBHOOK_SECRET.");
  return 0;
}

async function plan(rest: string[], pool: pg.Pool, print: (line: string) => void, freeStorageBytes: number): Promise<number> {
  const [workspaceId, ...more] = rest as [string, ...string[]];
  let chosen: PlanId | undefined;
  let until: Date | undefined;
  for (let i = 0; i < more.length; i++) {
    const word = more[i]!;
    if (word === "--comped-until") {
      const value = more[++i] ?? "";
      const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : new Date(Number.NaN);
      if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== value) {
        print("--comped-until needs a date, YYYY-MM-DD");
        return 2;
      }
      until = at;
    } else if (chosen === undefined && isPlanId(word)) chosen = word;
    else {
      print(`a plan is one of ${PLAN_IDS.join(", ")}`);
      return 2;
    }
  }
  if (chosen === undefined) {
    if (until !== undefined) {
      print("name the plan the comp is for");
      return 2;
    }
    const exists = await pool.query("SELECT 1 FROM app.workspace WHERE id = $1", [workspaceId]);
    if (exists.rowCount === 0) {
      print(`no workspace ${workspaceId}`);
      return 1;
    }
    const now = await planOf(pool, workspaceId);
    const gone = await deletedAt(pool, workspaceId);
    if (gone !== null) print(`${workspaceId} was deleted ${gone.toISOString()}, and is purged ${WORKSPACE_KEEP_DAYS} days after unless restored`);
    const how = now.compedUntil !== null ? `, comped until ${now.compedUntil.toISOString().slice(0, 10)}` : now.source === "stripe" ? `, through Stripe (${now.stripeStatus ?? "no status"})` : "";
    print(`${workspaceId}: ${now.limits.name}${how}`);
    return 0;
  }
  if ((await deletedAt(pool, workspaceId)) !== null) {
    print(`${workspaceId} is deleted: restore it first (admin restore-workspace)`);
    return 1;
  }
  try {
    const set = await setPlan(pool, workspaceId, chosen, { compedUntil: until });
    print(`${workspaceId}: ${set.limits.name}${set.compedUntil === null ? "" : `, comped until ${set.compedUntil.toISOString().slice(0, 10)}${until === undefined ? ` (${COMP_MONTHS} months)` : ""}`}`);
  } catch (error) {
    if (!(error instanceof PlanError)) throw error;
    print(error.message);
    return 1;
  }
  const notices = await planNotices(pool, { workspaceId, freeStorageBytes, history: false });
  if (notices.told > 0) print(`told owners and admins of ${notices.told} limit${notices.told === 1 ? "" : "s"} it's over`);
  return 0;
}

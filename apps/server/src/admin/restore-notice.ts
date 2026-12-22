import type pg from "pg";
import { INACTIVE_RECIPIENT, INVALID_EMAIL, MailError, type Message, type Transport } from "../mail.ts";
import { PRODUCT_NAME } from "../product.ts";

/**
 * After a restore (deploy/restore.md, "Tell people"; M7 PR 7, decision 0099): every owner and admin of a workspace is
 * asked to check who has access, since changes after the moment restored to are gone, revocations included. One email
 * a person, naming their workspaces. Plain text with no link, asking for nothing, so it can't be mistaken for, or
 * copied into, a request for a code or a password.
 */

/** What `admin tell-owners` needs beyond the database. */
export type TellOptions = {
  /** The sign-in mail transport (Postmark's transactional stream, or the mail file); null when mail is off. */
  transport: Transport | null;
  /** BACKUP_MODE=restore-only: a restore not yet checked, or a drill's copy, which must tell nobody. */
  restoreOnly: boolean;
  now?: () => Date;
};
export type Recipient = { userId: string; email: string; workspaces: string[] };

/** A moment restored to is at most this old: an older one is taken as a typo, since backups are kept 35 days. */
export const MAX_RESTORE_AGE_DAYS = 35;
/** The newest change being this much earlier than the moment given is worth a warning: the moment may be wrong. */
export const STALE_WARNING_MS = 60 * 60 * 1000;
/** Keeps two runs from sending together. */
const LOCK = 7_000_043;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Whether the time's date exists. JavaScript reads 30 February as 2 March rather than refusing it; a day past its
 * month's end always lands in another month, so the month says. (It refuses an hour of 24:30 or a minute of 60 itself.)
 */
function realDate(when: string): boolean {
  const [y, m, d] = [Number(when.slice(0, 4)), Number(when.slice(5, 7)), Number(when.slice(8, 10))];
  return new Date(Date.UTC(y, m - 1, d)).getUTCMonth() === m - 1;
}

/** The moment as people read it: "17 December 2026, 14:05 UTC". */
export function plainMoment(at: Date): string {
  const date = at.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
  return `${date}, ${time} UTC`;
}

/** The email for one person. */
export function restoreNotice(recipient: Recipient, restoredTo: Date): Message {
  const many = recipient.workspaces.length > 1;
  const text = [
    "Hello,",
    "",
    `We restored ${PRODUCT_NAME} from a backup, to how it was at ${plainMoment(restoredTo)}. Anything changed after that moment is gone from the server. Some of it may come back from devices that were offline, as they reconnect.`,
    "",
    `That includes changes to who has access. You're an owner or admin of ${many ? "these workspaces" : "this workspace"}:`,
    ...recipient.workspaces.map((name) => `- ${name}`),
    "",
    `Please check, in ${many ? "each one" : "it"}:`,
    "- members and guests: anyone removed after that moment is back;",
    "- invite links;",
    "- API tokens and connected apps;",
    "- read-only links to pages.",
    "",
    "You can also end your other sessions in Settings, under This device, then Where you're signed in.",
    "",
    `This email has no links and needs no reply. ${PRODUCT_NAME} never asks for a sign-in code or a password by email.`,
  ].join("\n");
  return { to: recipient.email, subject: `${PRODUCT_NAME} was restored from a backup: please check who has access`, text };
}

/** Each owner and admin of a workspace that isn't deleted, with their workspaces, by address. */
export async function restoreRecipients(pool: pg.Pool | pg.PoolClient): Promise<Recipient[]> {
  const { rows } = await pool.query<{ user_id: string; email: string; workspaces: string[] }>(
    `SELECT u.id AS user_id, u.email, array_agg(w.name ORDER BY w.name, w.id) AS workspaces
       FROM app.workspace_member m
       JOIN auth."user" u ON u.id = m.user_id
       JOIN app.workspace w ON w.id = m.workspace_id
      WHERE m.role IN ('owner', 'admin') AND m.removed_at IS NULL AND w.deleted_at IS NULL
      GROUP BY u.id, u.email
      ORDER BY lower(u.email), u.id`,
  );
  return rows.map((r) => ({ userId: r.user_id, email: r.email, workspaces: r.workspaces }));
}

/** The newest change people made that the database holds: pages, rows, comments and page text. */
export async function newestChange(pool: pg.Pool | pg.PoolClient): Promise<Date | null> {
  const { rows } = await pool.query<{ at: Date | null }>(
    `SELECT greatest(
       (SELECT max(updated_at) FROM app.page),
       (SELECT max(updated_at) FROM app.row_values),
       (SELECT max(created_at) FROM app.comment),
       (SELECT max(created_at) FROM page_bodies.page_update),
       (SELECT max(taken_at) FROM page_bodies.page_history)
     ) AS at`,
  );
  return rows[0]?.at ?? null;
}

/**
 * `admin tell-owners --restored-to <time> [--send]`. Without `--send` it prints who would be told and the message,
 * and sends nothing. Exit codes: 0 when everyone was told or on a dry run, 1 when someone was skipped or it stopped or
 * refused, 2 on usage.
 */
export async function tellOwners(args: string[], pool: pg.Pool, print: (line: string) => void, options: TellOptions, usage: string): Promise<number> {
  const now = options.now ?? (() => new Date());
  let when: string | undefined;
  let send = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--send" && !send) send = true;
    else if (args[i] === "--restored-to" && when === undefined && args[i + 1] !== undefined) when = args[++i];
    else {
      print(usage);
      return 2;
    }
  }
  if (when === undefined) {
    print(usage);
    return 2;
  }
  const restoredTo = new Date(when);
  if (!ISO.test(when) || Number.isNaN(restoredTo.getTime()) || !realDate(when)) {
    print(`--restored-to needs an ISO time with its zone, such as 2026-12-17T14:05:00Z, not ${JSON.stringify(when)}`);
    return 2;
  }
  if (restoredTo.getTime() > now().getTime()) {
    print(`--restored-to ${restoredTo.toISOString()} is in the future`);
    return 2;
  }
  if (now().getTime() - restoredTo.getTime() > MAX_RESTORE_AGE_DAYS * 86_400_000) {
    print(`--restored-to ${restoredTo.toISOString()} is more than ${MAX_RESTORE_AGE_DAYS} days ago, older than any backup is kept: check it`);
    return 2;
  }
  if (send && options.restoreOnly) {
    print("BACKUP_MODE is restore-only: this is a restore not yet checked, or a drill's copy, so nobody is told. Set BACKUP_MODE=on once it's checked (deploy/restore.md).");
    return 1;
  }
  if (send && options.transport === null) {
    print("mail is off (MAIL_TRANSPORT): nobody can be told");
    return 1;
  }
  const client = await pool.connect();
  try {
    if (send && !(await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [LOCK])).rows[0]!.ok) {
      print("another tell-owners is sending: wait for it to finish");
      return 1;
    }
    try {
      return await run(client, restoredTo, send, print, options.transport);
    } finally {
      if (send) await client.query("SELECT pg_advisory_unlock($1)", [LOCK]);
    }
  } finally {
    client.release();
  }
}

async function run(client: pg.PoolClient, restoredTo: Date, send: boolean, print: (line: string) => void, transport: Transport | null): Promise<number> {
  print(`restored to ${restoredTo.toISOString()} (${plainMoment(restoredTo)})`);
  const newest = await newestChange(client);
  print(`newest change in this database: ${newest === null ? "none" : newest.toISOString()}`);
  if (newest !== null && restoredTo.getTime() - newest.getTime() > STALE_WARNING_MS) {
    print("warning: that is more than an hour before the moment given; check the moment you restored to");
  }
  const told = new Set((await client.query<{ user_id: string }>("SELECT user_id FROM meta.restore_notice WHERE restored_to = $1", [restoredTo])).rows.map((r) => r.user_id));
  const everyone = await restoreRecipients(client);
  const left = everyone.filter((r) => !told.has(r.userId));
  print(`${everyone.length} to tell${told.size === 0 ? "" : `, ${everyone.length - left.length} told already`}, ${left.length} left`);
  if (!send) {
    for (const r of left) print(`- ${r.email}: ${r.workspaces.join(", ")}`);
    if (left[0] !== undefined) {
      const sample = restoreNotice(left[0], restoredTo);
      print("");
      print(`Subject: ${sample.subject}`);
      for (const line of sample.text.split("\n")) print(line);
    }
    print("");
    print("nothing sent: run again with --send");
    return 0;
  }
  let sent = 0;
  const skipped: string[] = [];
  for (const recipient of left) {
    try {
      await transport!.send(restoreNotice(recipient, restoredTo));
    } catch (error) {
      // Postmark answers 422 for most of its refusals, told apart by their code. Only an inactive or invalid address is
      // about this one person: skip it. Anything else, such as an unconfirmed sender, no credits, Postmark being down or
      // a bad token, would fail for everyone: stop, and a run again sends the rest.
      if (error instanceof MailError && error.status === 422 && (error.code === INACTIVE_RECIPIENT || error.code === INVALID_EMAIL)) {
        skipped.push(recipient.email);
        print(`skipped ${recipient.email}: ${error.message}`);
        continue;
      }
      print(`stopped after ${sent} sent: ${error instanceof Error ? error.message : String(error)}`);
      print("run it again to send the rest");
      return 1;
    }
    // Recorded after the send: a crash between the two sends one email twice, and never misses one.
    await client.query("INSERT INTO meta.restore_notice (user_id, restored_to) VALUES ($1, $2) ON CONFLICT DO NOTHING", [recipient.userId, restoredTo]);
    sent++;
  }
  print(`${sent} sent${skipped.length === 0 ? "" : `, ${skipped.length} skipped`}`);
  return skipped.length === 0 ? 0 : 1;
}

import { MAX_EMAIL_ITEMS, notificationEmail, type EmailItem, type NotificationKind } from "@workspace/notify";
import type pg from "pg";
import { INACTIVE_RECIPIENT, MailError, type Message, type Transport } from "./mail.ts";
import { unsubscribeUrl } from "./unsubscribe.ts";

/**
 * Email about what went unread (docs/design/m5-comments.md, "Email"; M5 PR 3; decision 0067). Every minute the server
 * looks for people with a notification told EMAIL_AFTER_MIN ago and still unread, and sends each one message per
 * workspace with everything unread there, the newer ones too, so a lively thread makes one email every ten minutes at
 * most. A person is claimed with a lease before their email is made, so two servers don't both send it; if a server
 * stops between sending and noting it, the lease lapses and the email is sent again rather than lost.
 *
 * Losing a page deletes its notifications (migration 0022), so what is read here is only what the person may see, and
 * `app.sees_page` is asked again as the email is made.
 */

/** How long a notification waits to be read in the app before it is emailed. */
export const EMAIL_AFTER_MIN = 10;
/** A notification told longer ago than this is never emailed: failures retry for a day, then it stays in the inbox. */
export const EMAIL_WITHIN_H = 24;
/** How long a server has to send one person's email before another may. Longer than a send may take (mail.ts). */
export const MAIL_LEASE_S = 120;
/** The longest wait between tries, in minutes. They double from one. */
export const MAX_RETRY_MIN = 120;
/** After this many failures in a row the mail service is taken to be down, and the rest wait for the next run. */
export const GIVE_UP_AFTER = 3;

export type MailRunOptions = {
  readonly pool: pg.Pool;
  readonly mail: Transport;
  readonly publicUrl: string;
  /** Signs the unsubscribe links. */
  readonly secret: string;
  /** Told of a failure without the person's address. */
  readonly log?: (message: string) => void;
};
export type MailRun = { sent: number; failed: number };

type Claim = { user_id: string; workspace_id: string; until: string };

/**
 * Takes the person who has waited longest, for a workspace, until the lease ends. `until` is how far this email reaches:
 * a minute short of now, so a notification whose transaction is still open isn't passed over unseen.
 */
async function claim(pool: pg.Pool): Promise<Claim | null> {
  const { rows } = await pool.query<Claim>(
    `WITH due AS (
       SELECT n.user_id, n.workspace_id FROM app.notification n JOIN app.page p ON p.id = n.page_id AND p.trashed_at IS NULL
       WHERE n.read_at IS NULL AND n.told_at <= now() - make_interval(mins => $1) AND n.told_at > now() - make_interval(hours => $2)
         AND NOT EXISTS (SELECT 1 FROM app.notification_setting s WHERE s.user_id = n.user_id AND s.workspace_id = n.workspace_id AND NOT s.email)
         AND NOT EXISTS (SELECT 1 FROM app.notification_email e WHERE e.user_id = n.user_id AND e.workspace_id = n.workspace_id AND (e.sent_until >= n.told_at OR e.retry_at > now()))
       GROUP BY n.user_id, n.workspace_id ORDER BY min(n.told_at), n.user_id LIMIT 1
     )
     INSERT INTO app.notification_email AS e (user_id, workspace_id, retry_at) SELECT user_id, workspace_id, now() + make_interval(secs => $3) FROM due
     ON CONFLICT (user_id, workspace_id) DO UPDATE SET retry_at = EXCLUDED.retry_at WHERE e.retry_at IS NULL OR e.retry_at <= now()
     RETURNING user_id, workspace_id, (now() - interval '1 minute')::text AS until`,
    [EMAIL_AFTER_MIN, EMAIL_WITHIN_H, MAIL_LEASE_S],
  );
  return rows[0] ?? null;
}

type Row = { kind: NotificationKind; actor: string | null; page_id: string; title: string; thread_id: string | null; block_id: string | null; excerpt: string; total: number; email: string; workspace: string };

/** The claimed person's email, or null when nothing is left to send: read, or lost, since the claim. */
async function compose({ pool, publicUrl, secret }: MailRunOptions, { user_id, workspace_id, until }: Claim): Promise<Message | null> {
  const { rows } = await pool.query<Row>(
    `SELECT n.kind, n.page_id, p.title, n.thread_id, n.block_id, n.excerpt, count(*) OVER ()::int AS total, u.email, w.name AS workspace,
            -- A guest isn't told who other guests are.
            CASE WHEN me.role = 'guest' AND a.role = 'guest' THEN NULL ELSE a.name END AS actor
     FROM app.notification n
     JOIN app.page p ON p.id = n.page_id AND p.trashed_at IS NULL
     JOIN app.workspace w ON w.id = n.workspace_id
     JOIN auth."user" u ON u.id = n.user_id AND u."emailVerified"
     JOIN app.workspace_member me ON me.workspace_id = n.workspace_id AND me.user_id = n.user_id AND me.removed_at IS NULL
     LEFT JOIN app.workspace_member a ON a.workspace_id = n.workspace_id AND a.user_id = n.actor_id
     LEFT JOIN app.notification_email e ON e.user_id = n.user_id AND e.workspace_id = n.workspace_id
     WHERE n.user_id = $1 AND n.workspace_id = $2 AND n.read_at IS NULL AND n.told_at <= $3::timestamptz AND n.told_at > e.sent_until
       AND n.told_at > now() - make_interval(hours => $4) AND app.sees_page(n.user_id, n.page_id)
     ORDER BY n.told_at DESC, n.id LIMIT $5`,
    [user_id, workspace_id, until, EMAIL_WITHIN_H, MAX_EMAIL_ITEMS],
  );
  const [first] = rows;
  if (first === undefined) return null;
  const at = `w=${encodeURIComponent(workspace_id)}`;
  const items = rows.map((r): EmailItem => {
    const place = r.thread_id !== null ? `#thread=${encodeURIComponent(r.thread_id)}` : r.block_id !== null ? `#block=${encodeURIComponent(r.block_id)}` : "";
    return { kind: r.kind, actor: r.actor, pageId: r.page_id, pageTitle: r.title, excerpt: r.excerpt, url: `${publicUrl}/p/${encodeURIComponent(r.page_id)}?${at}${place}` };
  });
  const stop = unsubscribeUrl(publicUrl, secret, { userId: user_id, workspaceId: workspace_id });
  return {
    to: first.email,
    ...notificationEmail({ workspace: first.workspace, items, total: first.total, inboxUrl: `${publicUrl}/inbox?${at}`, unsubscribeUrl: stop }),
    // One-click unsubscribe (RFC 8058): a mail app's own button posts to the link.
    headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

/** Sends everyone's email that is due, one person at a time. */
export async function sendNotificationMail(options: MailRunOptions, stopped: () => boolean = () => false): Promise<MailRun> {
  const { pool, mail, log = () => {} } = options;
  const run: MailRun = { sent: 0, failed: 0 };
  let inARow = 0;
  while (!stopped() && inARow < GIVE_UP_AFTER) {
    const claimed = await claim(pool);
    if (claimed === null) break;
    const who = [claimed.user_id, claimed.workspace_id];
    const done = () => pool.query("UPDATE app.notification_email SET sent_until = $3::timestamptz, failures = 0, retry_at = NULL WHERE user_id = $1 AND workspace_id = $2", [...who, claimed.until]);
    const message = await compose(options, claimed);
    if (message === null) {
      await done();
      continue;
    }
    try {
      await mail.send(message);
    } catch (error) {
      run.failed++;
      const answer = error instanceof MailError && error.status !== null ? `Postmark answered ${error.status}, code ${error.code ?? "unknown"}` : error instanceof Error ? error.name : "unknown error";
      if (error instanceof MailError && error.code === INACTIVE_RECIPIENT) {
        log(`notification email for ${claimed.user_id} dropped: ${answer}`);
        await done();
        continue;
      }
      inARow++;
      log(`notification email for ${claimed.user_id} failed, to be tried again: ${answer}`);
      await pool.query("UPDATE app.notification_email SET failures = failures + 1, retry_at = now() + make_interval(mins => LEAST(power(2, LEAST(failures, 10))::int, $3)) WHERE user_id = $1 AND workspace_id = $2", [...who, MAX_RETRY_MIN]);
      continue;
    }
    inARow = 0;
    run.sent++;
    await done();
  }
  return run;
}

/** Looks every `everyMs`, never twice at once. `stop` waits for the email being sent. */
export function startNotificationMail(options: MailRunOptions, everyMs: number): { stop: () => Promise<void> } {
  let stopped = false;
  let running: Promise<void> | null = null;
  const look = () => {
    running ??= sendNotificationMail(options, () => stopped)
      .then(
        () => {},
        (error: unknown) => options.log?.(`looking for notification email failed: ${error instanceof Error ? error.message : String(error)}`),
      )
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(look, everyMs);
  timer.unref();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

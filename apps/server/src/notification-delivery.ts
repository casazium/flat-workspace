import type { NotificationKind, Told } from "@workspace/notify";
import type pg from "pg";

/**
 * Telling people outside the app about what went unread (docs/design/m5-comments.md, "Email" and "Slack"; decisions 0067
 * and 0069). Email and Slack each have a channel here, with a record of their own of how far each person has been told.
 *
 * Every minute the server looks for people with a notification told DELIVER_AFTER_MIN ago and still unread, and sends
 * each one message per workspace with everything unread there, the newer ones too, so a lively thread makes one message
 * every ten minutes at most. A person is claimed with a lease before their message is made, so two servers don't both
 * send it; if a server stops between sending and noting it, the lease lapses and the message is sent again rather than
 * lost.
 *
 * Losing a page deletes its notifications (migration 0022), so what is read here is only what the person may see, and
 * `app.sees_page` is asked again as the message is made.
 */

/** How long a notification waits to be read in the app before it is sent elsewhere. */
export const DELIVER_AFTER_MIN = 10;
/** A notification told longer ago than this is never sent: failures retry for a day, then it stays in the inbox. */
export const DELIVER_WITHIN_H = 24;
/** How long a server has to send one person's message before another may. Longer than a send may take. */
export const LEASE_S = 120;
/** The longest wait between tries, in minutes. They double from one. */
export const MAX_RETRY_MIN = 120;
/** After this many failures in a row the service is taken to be down, and the rest wait for the next run. */
export const GIVE_UP_AFTER = 3;

/** One person's unread notifications in a workspace, newest first, at most the channel's `limit` of them. */
export type Due = { readonly userId: string; readonly workspaceId: string; readonly email: string; readonly workspace: string; readonly items: readonly Told[]; readonly total: number; readonly inboxUrl: string };

export type Channel = {
  /** In logs: "notification email for u_1 failed". */
  readonly name: string;
  readonly table: "notification_email" | "notification_slack";
  /** The column of app.notification_setting that turns it off. */
  readonly setting: "email" | "slack";
  readonly limit: number;
  /** SQL on `n`, a notification: whether this channel ever sends it. Asked as a person is claimed and as their message is made. */
  readonly covers?: string;
  /** SQL on `n`: whether its workspace can be sent to now. Only asked as a person is claimed, so one claimed is never passed over for it. */
  readonly open?: string;
  /** Sends it. False: there was nobody to send it to, which is no failure. */
  readonly send: (due: Due) => Promise<boolean>;
};

/** Why a message wasn't sent, without anyone's address or words in it. */
export class DeliveryError extends Error {
  override name = "DeliveryError";
  /** Trying again won't help: it is dropped, and stays in the inbox. */
  readonly drop: boolean;
  /** The service asked for a wait of this many seconds, which is no sign that it's down. */
  readonly waitS: number | null;
  constructor(message: string, { drop = false, waitS = null }: { drop?: boolean; waitS?: number | null } = {}) {
    super(message);
    this.drop = drop;
    this.waitS = waitS;
  }
}

export type DeliveryOptions = {
  readonly pool: pg.Pool;
  readonly publicUrl: string;
  /** Told of a failure without the person's address. */
  readonly log?: (message: string) => void;
};
export type DeliveryRun = { sent: number; failed: number };

type Claim = { user_id: string; workspace_id: string; until: string };

/**
 * Takes the person who has waited longest, for a workspace, until the lease ends. `until` is how far this message
 * reaches: a minute short of now, so a notification whose transaction is still open isn't passed over unseen.
 */
async function claim(pool: pg.Pool, { table, setting, covers = "true", open = "true" }: Channel): Promise<Claim | null> {
  const { rows } = await pool.query<Claim>(
    `WITH due AS (
       SELECT n.user_id, n.workspace_id FROM app.notification n JOIN app.page p ON p.id = n.page_id AND p.trashed_at IS NULL
       WHERE n.read_at IS NULL AND n.told_at <= now() - make_interval(mins => $1) AND n.told_at > now() - make_interval(hours => $2)
         AND (${covers}) AND (${open})
         AND NOT EXISTS (SELECT 1 FROM app.notification_setting s WHERE s.user_id = n.user_id AND s.workspace_id = n.workspace_id AND NOT s.${setting})
         AND NOT EXISTS (SELECT 1 FROM app.${table} e WHERE e.user_id = n.user_id AND e.workspace_id = n.workspace_id AND (e.sent_until >= n.told_at OR e.retry_at > now()))
       GROUP BY n.user_id, n.workspace_id ORDER BY min(n.told_at), n.user_id LIMIT 1
     )
     INSERT INTO app.${table} AS e (user_id, workspace_id, retry_at) SELECT user_id, workspace_id, now() + make_interval(secs => $3) FROM due
     ON CONFLICT (user_id, workspace_id) DO UPDATE SET retry_at = EXCLUDED.retry_at WHERE e.retry_at IS NULL OR e.retry_at <= now()
     RETURNING user_id, workspace_id, (now() - interval '1 minute')::text AS until`,
    [DELIVER_AFTER_MIN, DELIVER_WITHIN_H, LEASE_S],
  );
  return rows[0] ?? null;
}

type Row = { kind: NotificationKind; actor: string | null; page_id: string; title: string; thread_id: string | null; block_id: string | null; excerpt: string; total: number; email: string; workspace: string };

/** What the claimed person is to be told, or null when nothing is left to send: read, or lost, since the claim. */
async function unread(pool: pg.Pool, publicUrl: string, { table, limit, covers = "true" }: Channel, { user_id, workspace_id, until }: Claim): Promise<Due | null> {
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
     LEFT JOIN app.${table} e ON e.user_id = n.user_id AND e.workspace_id = n.workspace_id
     WHERE n.user_id = $1 AND n.workspace_id = $2 AND n.read_at IS NULL AND n.told_at <= $3::timestamptz AND n.told_at > e.sent_until
       AND n.told_at > now() - make_interval(hours => $4) AND (${covers}) AND app.sees_page(n.user_id, n.page_id)
     ORDER BY n.told_at DESC, n.id LIMIT $5`,
    [user_id, workspace_id, until, DELIVER_WITHIN_H, limit],
  );
  const [first] = rows;
  if (first === undefined) return null;
  const at = `w=${encodeURIComponent(workspace_id)}`;
  const items = rows.map((r): Told => {
    const place = r.thread_id !== null ? `#thread=${encodeURIComponent(r.thread_id)}` : r.block_id !== null ? `#block=${encodeURIComponent(r.block_id)}` : "";
    return { kind: r.kind, actor: r.actor, pageId: r.page_id, pageTitle: r.title, excerpt: r.excerpt, url: `${publicUrl}/p/${encodeURIComponent(r.page_id)}?${at}${place}` };
  });
  return { userId: user_id, workspaceId: workspace_id, email: first.email, workspace: first.workspace, items, total: first.total, inboxUrl: `${publicUrl}/inbox?${at}` };
}

/** Sends everyone's message that is due on a channel, one person at a time. */
export async function deliver({ pool, publicUrl, log = () => {} }: DeliveryOptions, channel: Channel, stopped: () => boolean = () => false): Promise<DeliveryRun> {
  const run: DeliveryRun = { sent: 0, failed: 0 };
  let inARow = 0;
  while (!stopped() && inARow < GIVE_UP_AFTER) {
    const claimed = await claim(pool, channel);
    if (claimed === null) break;
    const who = [claimed.user_id, claimed.workspace_id];
    const done = () => pool.query(`UPDATE app.${channel.table} SET sent_until = $3::timestamptz, failures = 0, retry_at = NULL WHERE user_id = $1 AND workspace_id = $2`, [...who, claimed.until]);
    const due = await unread(pool, publicUrl, channel, claimed);
    if (due === null) {
      await done();
      continue;
    }
    let sent: boolean;
    try {
      sent = await channel.send(due);
    } catch (error) {
      run.failed++;
      const refused = error instanceof DeliveryError ? error : null;
      const answer = refused !== null ? refused.message : error instanceof Error ? error.name : "unknown error";
      if (refused?.drop === true) {
        log(`${channel.name} for ${claimed.user_id} dropped: ${answer}`);
        await done();
      } else if (refused !== null && refused.waitS !== null) {
        log(`${channel.name} for ${claimed.user_id} waits ${refused.waitS} s: ${answer}`);
        await pool.query(`UPDATE app.${channel.table} SET retry_at = now() + make_interval(secs => $3) WHERE user_id = $1 AND workspace_id = $2`, [...who, refused.waitS]);
      } else {
        inARow++;
        log(`${channel.name} for ${claimed.user_id} failed, to be tried again: ${answer}`);
        await pool.query(`UPDATE app.${channel.table} SET failures = failures + 1, retry_at = now() + make_interval(mins => LEAST(power(2, LEAST(failures, 10))::int, $3)) WHERE user_id = $1 AND workspace_id = $2`, [...who, MAX_RETRY_MIN]);
      }
      continue;
    }
    inARow = 0;
    if (sent) run.sent++;
    await done();
  }
  return run;
}

/** Looks every `everyMs`, never twice at once. `stop` waits for the message being sent. */
export function startDelivery(options: DeliveryOptions, channel: Channel, everyMs: number): { stop: () => Promise<void> } {
  let stopped = false;
  let running: Promise<void> | null = null;
  const look = () => {
    running ??= deliver(options, channel, () => stopped)
      .then(
        () => {},
        (error: unknown) => options.log?.(`looking for ${channel.name} failed: ${error instanceof Error ? error.message : String(error)}`),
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

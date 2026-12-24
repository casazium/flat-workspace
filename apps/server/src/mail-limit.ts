import type pg from "pg";
import { INACTIVE_RECIPIENT, INVALID_EMAIL, MailError, type Transport } from "./mail.ts";

/**
 * Counting the emails this server sends (decision 0139). Email providers stop, or charge, past a number a month or a
 * day, and a sign-in code they refuse is only a line in the log: whoever asked for it is told it's on its way, as every
 * address is. So each send is counted; at 70% of MAIL_LIMIT the operator is told, by email and in the app; at 80%
 * notification emails wait, so what is left goes to sign-in codes; and a code refused is told of at once.
 */
export type MailKind = "code" | "notification" | "other";
export type MailLimit = {
  readonly count: number;
  readonly per: "month" | "day";
  /** The day of the month the provider's month starts on, or null when it isn't known. */
  readonly resetsOn: number | null;
  /** Whether notification emails wait near the limit. Codes never do. */
  readonly hold: boolean;
};

/** Of the limit: when the operator is told. */
export const NEAR = 0.7;
/** Of the limit: when notification emails start to wait. */
export const HOLD = 0.8;
/** A refused code is told of for this long. */
export const REFUSED_HOURS = 24;
/** A limit still near is told again after this long. */
export const REMIND_HOURS = 7 * 24;
/** An alert that couldn't be emailed is tried again after this long. */
export const RETRY_HOURS = 1;
/** How often the server looks. */
export const MAIL_WATCH_EVERY_MS = 5 * 60 * 1000;
const TODAY = "(now() AT TIME ZONE 'utc')::date";

/**
 * SQL for the first date counted toward the limit. A provider's month starts on a day of its own: the last such day,
 * or the month's last where it is shorter, when we know it. When we don't, it is the last 32 dates, today's included: a
 * period of 31 days that began partway through a day touches that many.
 */
export function periodStart({ per, resetsOn }: Pick<MailLimit, "per" | "resetsOn">, today = TODAY): string {
  if (per === "day") return today;
  if (resetsOn === null) return `(${today} - 31)`;
  const month = `date_trunc('month', (${today})::timestamp)`;
  return `(SELECT max(d) FROM (SELECT (m + make_interval(days => LEAST(${resetsOn}, extract(day FROM m + interval '1 month' - interval '1 day')::int) - 1))::date AS d
           FROM unnest(ARRAY[${month}, ${month} - interval '1 month']) AS m) AS starts WHERE d <= ${today})`;
}
/** Whether the limit's periods start on known days. The last 32 dates move along with today. */
const fixed = ({ per, resetsOn }: Pick<MailLimit, "per" | "resetsOn">) => per === "day" || resetsOn !== null;
/** How many emails sent make `share` of the limit. */
const reach = (limit: MailLimit, share: number) => Math.ceil(limit.count * share - 1e-9);

/** An address that can't be written to says nothing about the provider, and anyone joining by invite can give one. */
const aboutAddress = (error: unknown) => error instanceof MailError && (error.code === INACTIVE_RECIPIENT || error.code === INVALID_EMAIL);
/** Why it wasn't sent, in our words. */
const refusalOf = (error: unknown) => (error instanceof MailError && error.status !== null ? `the provider answered ${error.status}${error.code === null ? "" : `, code ${error.code}`}` : "the provider didn't answer");

type Log = (message: string, error?: unknown) => void;
const toConsole: Log = (message, error) => console.error(message, error ?? "");

/**
 * `transport`, with each send counted. A count that fails is logged: it never stops an email, or makes one sent look
 * unsent. `pool` must have a connection free while the sender holds its own, or the two wait for each other for ever.
 */
export function counted(transport: Transport, kind: MailKind, pool: pg.Pool, log: Log = toConsole): Transport {
  const count = async (sql: string, params: unknown[]) => {
    await pool.query(sql, params).catch((error: unknown) => log("server: counting an email failed", error));
  };
  return {
    send: async (message) => {
      try {
        await transport.send(message);
      } catch (error) {
        if (!aboutAddress(error)) {
          await count(
            `INSERT INTO meta.mail_count AS c (day, kind, refused, refused_at, refusal) VALUES (${TODAY}, $1, 1, now(), $2)
             ON CONFLICT (day, kind) DO UPDATE SET refused = c.refused + 1, refused_at = now(), refusal = EXCLUDED.refusal`,
            [kind, refusalOf(error)],
          );
        }
        throw error;
      }
      await count(
        `INSERT INTO meta.mail_count AS c (day, kind, sent, sent_at) VALUES (${TODAY}, $1, 1, now())
         ON CONFLICT (day, kind) DO UPDATE SET sent = c.sent + 1, sent_at = now()`,
        [kind],
      );
    },
  };
}

/** SQL for whether notification emails may go now, for the delivery channel's `open`; undefined when they never wait. */
export function roomForNotifications(limit: MailLimit | null): string | undefined {
  if (limit === null || !limit.hold) return undefined;
  return `(SELECT coalesce(sum(c.sent), 0) FROM meta.mail_count c WHERE c.day >= ${periodStart(limit)}) < ${reach(limit, HOLD)}`;
}

export type MailLevel = "near" | "held" | "reached";
export type MailStatus = {
  /** How much of the limit is used, or null when no limit is set. */
  readonly used: { readonly sent: number; readonly limit: number; readonly per: "month" | "day"; /** The first date counted, in UTC. */ readonly since: string; /** Whether the count starts again from a known day, so that `since` names the period. */ readonly fixed: boolean; readonly level: MailLevel | null; readonly holding: boolean } | null;
  /** The last sign-in code that couldn't be sent, within a day; `since`: whether one has been sent after it. */
  readonly refused: { readonly at: string; readonly why: string; readonly since: boolean } | null;
};

/** How email is going now. */
export async function mailStatus(pool: pg.Pool, limit: MailLimit | null): Promise<MailStatus> {
  const start = limit === null ? TODAY : periodStart(limit);
  const { rows } = await pool.query<{ sent: string; start: string; refused_at: Date | null; why: string | null; since: boolean | null }>(
    `SELECT (SELECT coalesce(sum(sent), 0) FROM meta.mail_count WHERE day >= ${start}) AS sent, to_char(${start}, 'YYYY-MM-DD') AS start, r.refused_at, r.refusal AS why,
            (SELECT max(sent_at) FROM meta.mail_count WHERE kind = 'code') > r.refused_at AS since
       FROM (VALUES (1)) AS one
       LEFT JOIN LATERAL (
         SELECT refused_at, refusal FROM meta.mail_count WHERE kind = 'code' AND refused_at > now() - make_interval(hours => $1) ORDER BY refused_at DESC LIMIT 1
       ) r ON true`,
    [REFUSED_HOURS],
  );
  const row = rows[0]!;
  const refused = row.refused_at === null ? null : { at: row.refused_at.toISOString(), why: row.why ?? "", since: row.since === true };
  if (limit === null) return { used: null, refused };
  const sent = Number(row.sent);
  const holding = limit.hold && sent >= reach(limit, HOLD);
  const level = sent >= limit.count ? "reached" : holding ? "held" : sent >= reach(limit, NEAR) ? "near" : null;
  return { used: { sent, limit: limit.count, per: limit.per, since: row.start, fixed: fixed(limit), level, holding }, refused };
}

/** The email about how much of the limit is used. */
export function limitMail({ sent, limit, per, since, level, holding }: NonNullable<MailStatus["used"]>): { subject: string; text: string } {
  return {
    subject: level === "reached" ? "the limit is reached" : `${Math.floor((sent / limit) * 100)}% of the limit is used`,
    text: [
      `This server has sent ${sent} emails ${per === "day" ? "today" : `since ${since}`}, and MAIL_LIMIT is ${limit} a ${per}.`,
      level === "reached" ? "The provider may refuse more, sign-in codes too, or charge for them." : "Past the limit, the provider may refuse more, sign-in codes too, or charge for them.",
      holding ? "Notification emails are waiting, so that what is left goes to sign-in codes. People still see their notifications in the app." : "Nothing is being held back.",
      "Check the provider's own count, and raise its plan and MAIL_LIMIT if this is ordinary use. See deploy/sign-in.md.",
    ].join("\n\n"),
  };
}

/** The email about a sign-in code that wasn't sent. */
export function refusedMail({ at, why, since }: NonNullable<MailStatus["refused"]>): { subject: string; text: string } {
  return {
    subject: "a sign-in code couldn't be sent",
    text: [
      `At ${at}, ${why}. The person was told their code is on its way, as everyone is, so they don't know.`,
      since ? "Codes have been sent since." : "No code has been sent since: people may be unable to sign in by code.",
      "Look at the provider's activity page and the server's log. See deploy/sign-in.md.",
    ].join("\n\n"),
  };
}

export type MailWatchDeps = {
  readonly pool: pg.Pool;
  readonly limit: MailLimit | null;
  /** Emails the operator. */
  readonly send: (subject: string, text: string) => Promise<void>;
  readonly log?: Log;
};

export type MailWatch = {
  /** Looks once; resolves with what the operator was emailed about. */
  check(): Promise<string[]>;
  start(): void;
  /** Stops looking; resolves once a look in progress has finished. */
  stop(): Promise<void>;
};

const LEVELS: readonly MailLevel[] = ["near", "held", "reached"];

/** Emails the operator when the limit comes near, notifications start to wait, or it is reached, in each period and weekly while it lasts; and about refused codes, once a day. */
export function watchMail({ pool, limit, send, log = toConsole }: MailWatchDeps): MailWatch {
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<string[]> | null = null;

  /**
   * Tells of `about` unless it was told within `everyHours`, in this period, by this server or another. It is claimed
   * for RETRY_HOURS and noted once it's sent, so one that fails, or a server that stops partway, is tried again then.
   */
  async function tell(about: MailLevel | "refused", everyHours: number, period: string | null, mail: { subject: string; text: string }): Promise<boolean> {
    const claimed = await pool.query(
      `INSERT INTO meta.mail_alert AS a (about, again_at, period) VALUES ($1, now() + make_interval(hours => $2), $3)
       ON CONFLICT (about) DO UPDATE SET again_at = EXCLUDED.again_at, period = EXCLUDED.period WHERE a.again_at <= now() OR a.period IS DISTINCT FROM EXCLUDED.period`,
      [about, RETRY_HOURS, period],
    );
    if (claimed.rowCount === 0) return false;
    log(`server: email: ${mail.subject}`);
    try {
      await send(mail.subject, mail.text);
    } catch (error) {
      log("server: email: telling the operator failed", error);
      return false;
    }
    await noted([about], everyHours, period);
    return true;
  }

  const noted = (about: readonly string[], everyHours: number, period: string | null) =>
    pool.query(
      `INSERT INTO meta.mail_alert (about, again_at, period) SELECT unnest($1::text[]), now() + make_interval(hours => $2), $3::date
       ON CONFLICT (about) DO UPDATE SET again_at = EXCLUDED.again_at, period = EXCLUDED.period`,
      [about, everyHours, period],
    );

  async function look(): Promise<string[]> {
    const { used, refused } = await mailStatus(pool, limit);
    const told: string[] = [];
    if (refused !== null && (await tell("refused", REFUSED_HOURS, null, refusedMail(refused)))) told.push("refused");
    const period = used?.fixed === true ? used.since : null;
    if (used !== null && used.level !== null && (await tell(used.level, REMIND_HOURS, period, limitMail(used)))) {
      told.push(used.level);
      // The levels under it are no news now, nor as the count comes down through them.
      await noted(LEVELS.slice(0, LEVELS.indexOf(used.level)), REMIND_HOURS, period);
    }
    return told;
  }

  function check() {
    running ??= look().finally(() => (running = null));
    return running;
  }

  return {
    check,
    start() {
      if (timer !== null) return;
      const tick = () => void check().catch((error: unknown) => log("server: email: looking at the counts failed", error));
      tick();
      timer = setInterval(tick, MAIL_WATCH_EVERY_MS);
      timer.unref();
    },
    async stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
      await running?.catch(() => {});
    },
  };
}

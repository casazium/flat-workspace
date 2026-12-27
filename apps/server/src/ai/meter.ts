import type { Feature, Mode, ModelUsage } from "@workspace/ai";
import type pg from "pg";

/**
 * Metering and caps (docs/design/m6-ai-mcp.md, "Metering and caps"; decision 0079). Caps hold before the money is
 * spent: a request is reserved at the most it could cost, inside a transaction holding an AI lock of the person's and
 * one of the workspace's own (never the workspace's write lock), and refused if that would pass a cap. When the reply
 * ends it is settled at its real cost. A reply that was cancelled, or whose usage the provider didn't give, is charged
 * its reservation; so is one not settled within fifteen minutes, since the server that sent it went away mid-reply.
 *
 * Months run in UTC from 00:00 on the 1st, and a request counts in the month it started.
 */
export const RESERVATION_MINUTES = 15;
export const PER_MINUTE = 30;
export const KEEP_MONTHS = 13;

export type AiRefusalCode = "off" | "plan" | "not-set-up" | "key-broken" | "guest" | "rate" | "cap" | "person-cap" | "day-cap" | "budget" | "private" | "page" | "input" | "answer-cap";

/** A refusal the person is told about: its status, a code the app words, and what to say. */
export class AiRefusal extends Error {
  override name = "AiRefusal";
  readonly status: number;
  readonly code: AiRefusalCode;
  constructor(status: number, code: AiRefusalCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** The first of the UTC month `at` falls in, as YYYY-MM-01. */
export function monthOf(at: Date): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/**
 * Who pays for a request (M7 PR 3; decision 0090): a workspace paying through Stripe (`customer`, billed at cost plus
 * 10% on its invoice), us (`us`: comped workspaces, and plans set by hand), or nobody we know of (`none`: the
 * workspace's own key or endpoint). Settled when the request is reserved.
 */
export type Payer = "none" | "us" | "customer";

export type ReserveInput = {
  readonly workspaceId: string;
  readonly userId: string;
  readonly feature: Feature;
  readonly mode: Mode;
  readonly model: string;
  /** Who pays: `none` for own keys and endpoints, which isn't managed AI. Defaults to `us` for managed, `none` otherwise. */
  readonly payer?: Payer;
  /** What counts against caps if the request costs its worst case. */
  readonly reservedMicros: number;
  /** The admins' monthly limit for the workspace, counting every mode, or null for none. */
  readonly capMicros: number | null;
  /**
   * The server's monthly limit for a workspace's managed AI, counting only the month's requests with the same payer:
   * AI_WORKSPACE_MONTHLY_CAP for what we pay for, the paid cap for what the workspace is billed. What a workspace spent
   * on its own key never used up either. Null, or left out, for none.
   */
  readonly serverCapMicros?: number | null;
  /** Each person's monthly limit in the workspace, or null for none. */
  readonly personCapMicros: number | null;
  /** Every workspace together, this month, or null for none; only managed AI counts towards it. */
  readonly budgetMicros: number | null;
  /** What we pay for, every workspace together, this month (AI_COMP_MONTHLY_BUDGET), or null, or left out, for none. */
  readonly compBudgetMicros?: number | null;
  /**
   * What one person may spend on managed AI in a UTC day, across their workspaces (question 7: $5), or null, or left
   * out, for none. Counted like the other limits, reservations included, so it holds before the money is spent.
   */
  readonly personDayMicros?: number | null;
  readonly now: Date;
};

const lockKey = (kind: string, id: string) => `ai-${kind}:${id}`;

/** Charges every reservation older than fifteen minutes, in the workspace or everywhere. Charged, never released. */
export async function chargeStale(client: pg.PoolClient | pg.Pool, now: Date, workspaceId: string | null): Promise<number> {
  const { rowCount } = await client.query(
    `UPDATE app.ai_usage SET state = 'charged', charged_micros = reserved_micros, settled_at = $1
      WHERE state = 'reserved' AND started_at < $1::timestamptz - make_interval(mins => $2) AND ($3::text IS NULL OR workspace_id = $3)`,
    [now, RESERVATION_MINUTES, workspaceId],
  );
  return rowCount ?? 0;
}

/** Reserves a request, or throws AiRefusal saying which limit it would pass. Returns the usage row's id. */
export async function reserve(pool: pg.Pool, input: ReserveInput): Promise<string> {
  const month = monthOf(input.now);
  const payer: Payer = input.payer ?? (input.mode === "managed" ? "us" : "none");
  if ((input.mode === "managed") !== (payer !== "none")) throw new Error(`a ${input.mode} request can't be paid for by ${payer}`);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // The person first, then the workspace, always in that order, so two requests can't wait on each other.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey("person", input.userId)]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [lockKey("workspace", input.workspaceId)]);
    await chargeStale(client, input.now, input.workspaceId);
    const recent = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM app.ai_usage WHERE user_id = $1 AND started_at > $2::timestamptz - interval '1 minute'", [input.userId, input.now]);
    if (recent.rows[0]!.n >= PER_MINUTE) throw new AiRefusal(429, "rate", `at most ${PER_MINUTE} AI requests a minute: try again in a moment`);
    const spent = await client.query<{ workspace: string; managed: string; person: string }>(
      `SELECT coalesce(sum(coalesce(charged_micros, reserved_micros)), 0)::text AS workspace,
              coalesce(sum(coalesce(charged_micros, reserved_micros)) FILTER (WHERE payer = $4), 0)::text AS managed,
              coalesce(sum(coalesce(charged_micros, reserved_micros)) FILTER (WHERE user_id = $3), 0)::text AS person
         FROM app.ai_usage WHERE workspace_id = $1 AND month = $2`,
      [input.workspaceId, month, input.userId, payer],
    );
    const workspaceSpent = Number(spent.rows[0]!.workspace);
    const managedSpent = Number(spent.rows[0]!.managed);
    const personSpent = Number(spent.rows[0]!.person);
    const serverCap = input.serverCapMicros ?? null;
    if (input.capMicros !== null && workspaceSpent + input.reservedMicros > input.capMicros) throw new AiRefusal(429, "cap", "this workspace has reached its AI limit for the month");
    if (serverCap !== null && payer !== "none" && managedSpent + input.reservedMicros > serverCap) throw new AiRefusal(429, "cap", "this workspace has reached its AI limit for the month");
    if (input.personCapMicros !== null && personSpent + input.reservedMicros > input.personCapMicros) throw new AiRefusal(429, "person-cap", "you have reached your AI limit in this workspace for the month");
    const dayCap = input.personDayMicros ?? null;
    if (input.mode === "managed" && dayCap !== null) {
      // Every workspace's managed AI: the server pays for all of it. The person's lock is held, so their requests
      // elsewhere wait for this one.
      const today = await client.query<{ spent: string }>(
        `SELECT coalesce(sum(coalesce(charged_micros, reserved_micros)), 0)::text AS spent FROM app.ai_usage
          WHERE user_id = $1 AND mode = 'managed' AND started_at >= date_trunc('day', $2::timestamptz AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
        [input.userId, input.now],
      );
      if (Number(today.rows[0]!.spent) + input.reservedMicros > dayCap) throw new AiRefusal(429, "day-cap", "you have reached today's AI limit: it starts again at midnight UTC");
    }
    if (input.mode === "managed") {
      if (input.budgetMicros !== null && input.reservedMicros > input.budgetMicros) throw new AiRefusal(503, "budget", "AI is busy on this server: try again later");
      const pools: [string, number | null][] = [["all", input.budgetMicros]];
      // What we pay for has a budget of its own, so the partners we pay for can't use up what paying workspaces need.
      if (payer === "us") pools.push(["us", input.compBudgetMicros ?? null]);
      for (const [name, limit] of pools) {
        if (limit !== null && input.reservedMicros > limit) throw new AiRefusal(503, "budget", "AI is busy on this server: try again later");
        const total = await client.query(
          `INSERT INTO app.ai_month_total (month, pool, micros) VALUES ($1, $4, $2)
             ON CONFLICT (month, pool) DO UPDATE SET micros = app.ai_month_total.micros + EXCLUDED.micros
             WHERE $3::bigint IS NULL OR app.ai_month_total.micros + EXCLUDED.micros <= $3::bigint
           RETURNING micros`,
          [month, input.reservedMicros, limit, name],
        );
        if (total.rowCount === 0) throw new AiRefusal(503, "budget", "AI is busy on this server: try again later");
      }
    }
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO app.ai_usage (workspace_id, user_id, started_at, month, feature, mode, model, reserved_micros, payer)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text`,
      [input.workspaceId, input.userId, input.now, month, input.feature, input.mode, input.model, input.reservedMicros, payer],
    );
    await client.query("COMMIT");
    return rows[0]!.id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export type Settlement = {
  /** What counts against caps. */
  readonly chargedMicros: number;
  /** The provider's list price, or null for a model without one. */
  readonly costMicros: number | null;
  readonly usage: readonly ModelUsage[];
};

/**
 * Settles a reservation at its real cost. A reservation the sweep already charged stays charged: the late answer
 * changes nothing. Returns whether this call settled it.
 */
export async function settle(pool: pg.Pool, id: string, settlement: Settlement, now: Date): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ reserved: string; month: string; mode: string; payer: Payer }>(
      `UPDATE app.ai_usage SET state = 'settled', charged_micros = $2, cost_micros = $3, usage = $4::jsonb, settled_at = $5
        WHERE id = $1 AND state = 'reserved' RETURNING reserved_micros::text AS reserved, to_char(month, 'YYYY-MM-DD') AS month, mode, payer`,
      [id, settlement.chargedMicros, settlement.costMicros, JSON.stringify(settlement.usage), now],
    );
    const row = rows[0];
    if (row !== undefined && row.mode === "managed") {
      const change = settlement.chargedMicros - Number(row.reserved);
      // Its reservation made the rows; a total pruned or missing meanwhile starts again from this change.
      for (const name of row.payer === "us" ? ["all", "us"] : ["all"]) {
        await client.query(
          "INSERT INTO app.ai_month_total (month, pool, micros) VALUES ($1, $3, greatest($2, 0)) ON CONFLICT (month, pool) DO UPDATE SET micros = app.ai_month_total.micros + $2",
          [row.month, change, name],
        );
      }
    }
    await client.query("COMMIT");
    return row !== undefined;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Charges a reservation in full: the reply was cancelled, broke off, or ended without usage. `usage` is kept when the
 * provider gave some. The running total already holds the reservation, so it doesn't change.
 */
export async function chargeReserved(pool: pg.Pool, id: string, now: Date, usage: readonly ModelUsage[] | null = null): Promise<boolean> {
  const { rowCount } = await pool.query(
    "UPDATE app.ai_usage SET state = 'charged', charged_micros = reserved_micros, usage = $3::jsonb, settled_at = $2 WHERE id = $1 AND state = 'reserved'",
    [id, now, usage === null ? null : JSON.stringify(usage)],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The sweep, run every minute: stale reservations charged, rows older than 13 months deleted, except a workspace's
 * billed requests that haven't gone on an invoice yet.
 */
export async function sweep(pool: pg.Pool, now: Date): Promise<{ charged: number; deleted: number }> {
  const charged = await chargeStale(pool, now, null);
  const { rowCount } = await pool.query(
    "DELETE FROM app.ai_usage WHERE started_at < $1::timestamptz - make_interval(months => $2) AND (payer <> 'customer' OR billed_id IS NOT NULL)",
    [now, KEEP_MONTHS],
  );
  await pool.query("DELETE FROM app.ai_notice WHERE month < date_trunc('month', $1::timestamptz AT TIME ZONE 'UTC') - make_interval(months => $2)", [now, KEEP_MONTHS]);
  await pool.query("DELETE FROM app.ai_month_total WHERE month < date_trunc('month', $1::timestamptz AT TIME ZONE 'UTC') - make_interval(months => $2)", [now, KEEP_MONTHS]);
  return { charged, deleted: rowCount ?? 0 };
}

export type MonthSummary = {
  readonly month: string;
  /** Settled and charged, plus what is reserved now. */
  readonly spentMicros: number;
  readonly reservedMicros: number;
  readonly requests: number;
  readonly byPerson: ReadonlyArray<{ userId: string | null; name: string | null; spentMicros: number; requests: number }>;
  readonly byFeature: ReadonlyArray<{ feature: string; spentMicros: number; requests: number }>;
};

/** A workspace's month, for its admins. A deleted account's rows are one line without a name. */
export async function monthSummary(pool: pg.Pool, workspaceId: string, month: string): Promise<MonthSummary> {
  const totals = await pool.query<{ spent: string; reserved: string; n: number }>(
    `SELECT coalesce(sum(coalesce(charged_micros, reserved_micros)), 0)::text AS spent,
            coalesce(sum(reserved_micros) FILTER (WHERE state = 'reserved'), 0)::text AS reserved, count(*)::int AS n
       FROM app.ai_usage WHERE workspace_id = $1 AND month = $2`,
    [workspaceId, month],
  );
  const people = await pool.query<{ user_id: string | null; name: string | null; spent: string; n: number }>(
    `SELECT u.user_id, m.name, sum(coalesce(u.charged_micros, u.reserved_micros))::text AS spent, count(*)::int AS n
       FROM app.ai_usage u LEFT JOIN app.workspace_member m ON m.workspace_id = u.workspace_id AND m.user_id = u.user_id
      WHERE u.workspace_id = $1 AND u.month = $2 GROUP BY u.user_id, m.name ORDER BY sum(coalesce(u.charged_micros, u.reserved_micros)) DESC, u.user_id`,
    [workspaceId, month],
  );
  const features = await pool.query<{ feature: string; spent: string; n: number }>(
    `SELECT feature, sum(coalesce(charged_micros, reserved_micros))::text AS spent, count(*)::int AS n
       FROM app.ai_usage WHERE workspace_id = $1 AND month = $2 GROUP BY feature ORDER BY feature`,
    [workspaceId, month],
  );
  const t = totals.rows[0]!;
  return {
    month,
    spentMicros: Number(t.spent),
    reservedMicros: Number(t.reserved),
    requests: t.n,
    byPerson: people.rows.map((r) => ({ userId: r.user_id, name: r.name, spentMicros: Number(r.spent), requests: r.n })),
    byFeature: features.rows.map((r) => ({ feature: r.feature, spentMicros: Number(r.spent), requests: r.n })),
  };
}

const csvCell = (value: string | number | null) => {
  const text = value === null ? "" : String(value);
  // A cell a spreadsheet would read as a formula starts with a quote instead.
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The month's requests as CSV, oldest first, amounts in dollars. */
export async function monthCsv(pool: pg.Pool, workspaceId: string, month: string): Promise<string> {
  const { rows } = await pool.query<{ started_at: Date; name: string | null; feature: string; mode: string; model: string; state: string; charged: string | null; reserved: string; cost: string | null; usage: ModelUsage[] | null }>(
    `SELECT u.started_at, m.name, u.feature, u.mode, u.model, u.state, u.charged_micros::text AS charged, u.reserved_micros::text AS reserved, u.cost_micros::text AS cost, u.usage
       FROM app.ai_usage u LEFT JOIN app.workspace_member m ON m.workspace_id = u.workspace_id AND m.user_id = u.user_id
      WHERE u.workspace_id = $1 AND u.month = $2 ORDER BY u.started_at, u.id`,
    [workspaceId, month],
  );
  const usd = (micros: string | null) => (micros === null ? null : (Number(micros) / 1_000_000).toFixed(6));
  const sum = (usage: ModelUsage[] | null, key: keyof Omit<ModelUsage, "model">) => (usage === null ? null : usage.reduce((n, u) => n + u[key], 0));
  const lines = [["started_at", "person", "feature", "mode", "model", "state", "charged_usd", "list_price_usd", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"].join(",")];
  for (const r of rows) {
    lines.push(
      [r.started_at.toISOString(), r.name, r.feature, r.mode, r.model, r.state, usd(r.charged ?? r.reserved), usd(r.cost), sum(r.usage, "input"), sum(r.usage, "output"), sum(r.usage, "cacheRead"), sum(r.usage, "cacheWrite")]
        .map(csvCell)
        .join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

export type NoticeInput = {
  readonly workspaceId: string;
  readonly now: Date;
  /** The admins' monthly limit, counting every mode, or null for none. */
  readonly capMicros: number | null;
  /** The server's monthly limit for the workspace's managed AI, counting the month's requests of `payer` only, or null. */
  readonly serverCapMicros: number | null;
  /** Whose requests the server's limit counts: `us` unless given. */
  readonly payer?: Exclude<Payer, "none">;
  /** A request was just refused for the workspace's limit: it is reached, whatever the sums say. */
  readonly refused?: boolean;
};

/** The levels a workspace's owners and admins are told of. */
export const NOTICE_PERCENTS = [80, 100] as const;

/**
 * Tells a workspace's owners and admins, in their inbox, when its AI has used 80% of the month's limit, and again when
 * it has used all of it (docs/design/m6-ai-mcp.md, "Metering and caps"). Each level goes out once a month, however many
 * requests cross it together: `app.ai_notice` records it in the transaction that tells them. Jumping past both at once
 * sends only the 100% one. Returns the level told, or null.
 */
export async function noticeLimits(pool: pg.Pool, input: NoticeInput): Promise<80 | 100 | null> {
  if (input.capMicros === null && input.serverCapMicros === null) return null;
  const month = monthOf(input.now);
  // What was spent: requests still running hold a reservation, which isn't spending yet (they often settle far below
  // it), so a burst of them neither crosses a level early nor makes a refusal look like the month's end.
  const { rows } = await pool.query<{ workspace: string; managed: string; running: boolean }>(
    `SELECT coalesce(sum(charged_micros) FILTER (WHERE state <> 'reserved'), 0)::text AS workspace,
            coalesce(sum(charged_micros) FILTER (WHERE state <> 'reserved' AND payer = $3), 0)::text AS managed,
            bool_or(state = 'reserved') IS TRUE AS running
       FROM app.ai_usage WHERE workspace_id = $1 AND month = $2`,
    [input.workspaceId, month, input.payer ?? "us"],
  );
  // Used, as a share of each limit; the nearer limit decides. A limit of nothing is used up by anything at all.
  const share = (spent: number, cap: number | null) => (cap === null ? 0 : cap === 0 ? (spent > 0 ? 1 : 0) : spent / cap);
  const used = Math.max(share(Number(rows[0]!.workspace), input.capMicros), share(Number(rows[0]!.managed), input.serverCapMicros));
  // A refusal with nothing else running means not even one more request fits this month: that is the limit reached.
  const level = (input.refused === true && !rows[0]!.running) || used >= 1 ? 100 : used >= 0.8 ? 80 : null;
  if (level === null) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const told = await client.query<{ percent: number }>(
      "INSERT INTO app.ai_notice (workspace_id, month, percent, at) SELECT $1, $2, p, $4 FROM unnest($3::smallint[]) AS p ON CONFLICT DO NOTHING RETURNING percent",
      [input.workspaceId, month, level === 100 ? [80, 100] : [80], input.now],
    );
    const sent = told.rows.some((r) => r.percent === level);
    if (sent) {
      await client.query(
        `INSERT INTO app.notification (user_id, workspace_id, page_id, kind, excerpt, created_at)
           SELECT user_id, workspace_id, NULL, 'ai_limit', $2, $3 FROM app.workspace_member
            WHERE workspace_id = $1 AND removed_at IS NULL AND role IN ('owner', 'admin')`,
        [input.workspaceId, String(level), input.now],
      );
    }
    await client.query("COMMIT");
    return sent ? level : null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

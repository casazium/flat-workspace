import { countsAsMember, HISTORY_HOLD_DAYS, HISTORY_NOTICE_DAYS, isPlanId, PLAN_LIMITS, type PlanId, type PlanLimits } from "@workspace/schema/plans";
import type pg from "pg";
import type { Transport } from "../mail.ts";
import { lockWorkspaces } from "../upload/store.ts";

/**
 * Plans and their limits on the server (docs/design/m7-beta.md, "Plans and their limits"; M7 PR 1; decision 0088).
 * What each plan allows lives in @workspace/schema/plans; which plan a workspace is on is `app.workspace_plan`, and
 * every change of it is logged in `app.workspace_plan_change` (migration 0035). A workspace without a row is on Free,
 * and so is one whose comp has ended.
 *
 * Over a limit, nothing is deleted except page history, after HISTORY_HOLD_DAYS and a notice: new members aren't let
 * in above the cap, uploads and imports are refused above the quota, managed AI stops, and owners and admins are told.
 */
export type Source = "free" | "stripe" | "comped";
export type ChangeBy = "operator" | "comp_end" | "stripe" | "check" | "migration" | "deletion";

export type WorkspacePlan = {
  readonly plan: PlanId;
  readonly source: Source;
  /** When a comp ends; null when the workspace isn't comped. */
  readonly compedUntil: Date | null;
  readonly limits: PlanLimits;
  /** A Stripe plan's subscription status (M7 PR 2), such as active or past_due; null for any other. */
  readonly stripeStatus: string | null;
};

type Db = Pick<pg.ClientBase, "query">;
const DAY_MS = 24 * 60 * 60 * 1000;
/** How long the operator's comp lasts when no end is given: the 12 months the proposal promises partners. */
export const COMP_MONTHS = 12;

const FREE: WorkspacePlan = { plan: "free", source: "free", compedUntil: null, limits: PLAN_LIMITS.free, stripeStatus: null };

/** The plan in force at `now`. A comp that has ended is Free, even before the nightly run records it. */
export async function planOf(db: Db, workspaceId: string, now: Date = new Date()): Promise<WorkspacePlan> {
  const { rows } = await db.query<{ plan: string; source: Source; comped_until: Date | null; stripe_status: string | null }>(
    "SELECT plan, source, comped_until, stripe_status FROM app.workspace_plan WHERE workspace_id = $1",
    [workspaceId],
  );
  const r = rows[0];
  if (r === undefined || !isPlanId(r.plan) || (r.comped_until !== null && r.comped_until <= now)) return FREE;
  return { plan: r.plan, source: r.source, compedUntil: r.comped_until, limits: PLAN_LIMITS[r.plan], stripeStatus: r.stripe_status };
}

/**
 * What a workspace may store. Free's is the server's own setting (WORKSPACE_STORAGE_GB, 2 GB by default), so whoever
 * runs it can give every Free workspace more or less; the others are the plan's.
 */
export const storageLimit = (plan: WorkspacePlan, freeBytes: number): number => (plan.plan === "free" ? freeBytes : plan.limits.storageBytes);

export async function storageQuota(db: Db, workspaceId: string, freeBytes: number, now: Date = new Date()): Promise<number> {
  return storageLimit(await planOf(db, workspaceId, now), freeBytes);
}

/** Members now, owners and admins included, guests not; each person once however many devices they use. */
export async function memberCount(db: Db, workspaceId: string): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.workspace_member WHERE workspace_id = $1 AND removed_at IS NULL AND role <> 'guest'", [workspaceId]);
  return rows[0]!.n;
}

/** Why one more member can't join, or null when they can. `members` counts the workspace's members now. */
export function seatRefusal(plan: WorkspacePlan, members: number): string | null {
  const cap = plan.limits.memberCap;
  if (cap === null || members < cap) return null;
  return `this workspace is on ${plan.limits.name}, which allows ${cap} members, and it has ${members}: an owner can change the plan, or the person can join as a guest`;
}

/**
 * Whether someone becoming a member with `role` needs a seat: they count, and aren't counted now. The caller holds the
 * workspace's lock, under which every way to become a member runs, so two can't both take the last seat.
 */
export async function checkSeat(db: Db, workspaceId: string, role: string, currentRole: string | null, now: Date = new Date()): Promise<string | null> {
  if (!countsAsMember(role) || countsAsMember(currentRole)) return null;
  return seatRefusal(await planOf(db, workspaceId, now), await memberCount(db, workspaceId));
}

/**
 * The Stripe statuses under which a subscription gives its plan (docs/design/m7-beta.md, "What each status means"):
 * one definition for refusing a second Checkout, choosing a workspace's subscription, finding duplicates and refusing a
 * hand-set plan. `incomplete` isn't: it is Free until paid, and Stripe expires it after 23 hours.
 */
export const LIVE_STATUSES = ["active", "trialing", "past_due"] as const;
export const isLive = (status: string | null | undefined): boolean => status !== null && status !== undefined && (LIVE_STATUSES as readonly string[]).includes(status);

export class PlanError extends Error {
  override name = "PlanError";
}

/**
 * Sets a workspace's plan by hand, as the operator does for comps (`admin plan`), and logs it. A paid plan set this way
 * is comped, until `compedUntil` (COMP_MONTHS from now if not given); Free ends any comp. Stripe's plans are set by its
 * webhook (M7 PR 2), never here, so a paying workspace's plan isn't changed by hand.
 */
export async function setPlan(pool: pg.Pool, workspaceId: string, plan: PlanId, { compedUntil, now = new Date(), by = "operator" }: { compedUntil?: Date | undefined; now?: Date; by?: ChangeBy } = {}): Promise<WorkspacePlan> {
  if (plan === "free" && compedUntil !== undefined) throw new PlanError("Free isn't comped: leave out --comped-until");
  const until = plan === "free" ? null : (compedUntil ?? addMonths(now, COMP_MONTHS));
  if (until !== null && until <= now) throw new PlanError("a comp must end in the future");
  const source: Source = plan === "free" ? "free" : "comped";
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT 1 FROM app.workspace WHERE id = $1", [workspaceId]);
    if (found.rowCount === 0) throw new PlanError(`no workspace ${workspaceId}`);
    // The lock every way of becoming a member holds, so a join never counts seats against a plan being changed.
    await lockWorkspaces(client, [workspaceId]);
    const current = await client.query<{ source: Source; stripe_status: string | null }>("SELECT source, stripe_status FROM app.workspace_plan WHERE workspace_id = $1 FOR UPDATE", [workspaceId]);
    // A subscription that has lapsed (cancelled, unpaid, never paid) can be comped over; a live one is changed in Stripe.
    const row = current.rows[0];
    if (row?.source === "stripe" && isLive(row.stripe_status)) throw new PlanError(`${workspaceId} pays through Stripe: change its plan there`);
    await client.query(
      `INSERT INTO app.workspace_plan (workspace_id, plan, source, comped_until, updated_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (workspace_id) DO UPDATE SET plan = $2, source = $3, comped_until = $4, stripe_status = NULL, period_end = NULL, subscription_id = NULL, cancel_at_period_end = false, updated_at = $5`,
      [workspaceId, plan, source, until, now],
    );
    await logChange(client, workspaceId, plan, source, until, by, now);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return { plan, source, compedUntil: until, limits: PLAN_LIMITS[plan], stripeStatus: null };
}

async function logChange(db: Db, workspaceId: string, plan: PlanId, source: Source, compedUntil: Date | null, by: ChangeBy, at: Date): Promise<void> {
  await db.query("INSERT INTO app.workspace_plan_change (workspace_id, at, plan, source, history_days, made_by, comped_until) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
    workspaceId,
    at,
    plan,
    source,
    PLAN_LIMITS[plan].historyDays,
    by,
    compedUntil,
  ]);
}

/** `at` plus whole calendar months, in UTC, kept within the month it lands in (31 January plus one is 28 February). */
export function addMonths(at: Date, months: number): Date {
  const d = new Date(at.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * Moves workspaces whose comp has ended to Free, logging each change at the moment the comp ended, so history is held
 * from then. Already Free in force (planOf); this records it. Returns how many.
 */
export async function endComps(pool: pg.Pool, now: Date = new Date()): Promise<number> {
  const { rows } = await pool.query<{ workspace_id: string; ended: Date }>(
    `WITH ended AS (SELECT workspace_id, comped_until FROM app.workspace_plan WHERE source = 'comped' AND comped_until <= $1 FOR UPDATE),
          moved AS (UPDATE app.workspace_plan p SET plan = 'free', source = 'free', comped_until = NULL, updated_at = $1 FROM ended e WHERE p.workspace_id = e.workspace_id RETURNING p.workspace_id)
     INSERT INTO app.workspace_plan_change (workspace_id, at, plan, source, history_days, made_by)
       SELECT e.workspace_id, e.comped_until, 'free', 'free', $2, 'comp_end' FROM ended e JOIN moved m USING (workspace_id)
     RETURNING workspace_id, at AS ended`,
    [now, PLAN_LIMITS.free.historyDays],
  );
  return rows.length;
}

/** Days of history a workspace keeps at `at` (migration 0035's function). */
export async function historyDays(db: Db, workspaceId: string, at: Date): Promise<number> {
  const { rows } = await db.query<{ days: number }>("SELECT app.workspace_history_days($1, $2, $3) AS days", [workspaceId, at, PLAN_LIMITS.free.historyDays]);
  return rows[0]!.days;
}

/** What a workspace uses of its plan, for the plan screen and the nightly check. */
export type Usage = { readonly members: number; readonly guests: number; /** What files store, removed ones included until they are deleted. */ readonly storageBytes: number; /** Of that, what only removed files hold (decision 0151). */ readonly removedBytes: number; readonly managedAi: boolean };

export async function usageOf(db: Db, workspaceId: string): Promise<Usage> {
  const { rows } = await db.query<{ members: number; guests: number; bytes: string; removed: string; managed: boolean }>(
    `SELECT count(*) FILTER (WHERE m.role <> 'guest')::int AS members, count(*) FILTER (WHERE m.role = 'guest')::int AS guests,
            (app.workspace_attachment_bytes($1) + app.workspace_import_bytes($1))::text AS bytes,
            app.workspace_removed_bytes($1)::text AS removed,
            COALESCE((SELECT s.ai_enabled AND s.mode = 'managed' FROM app.ai_setting s WHERE s.workspace_id = $1), true) AS managed
       FROM app.workspace_member m WHERE m.workspace_id = $1 AND m.removed_at IS NULL`,
    [workspaceId],
  );
  const r = rows[0]!;
  return { members: r.members, guests: r.guests, storageBytes: Number(r.bytes), removedBytes: Number(r.removed), managedAi: r.managed };
}

/** A limit a workspace has passed, as its notice names it. */
export type Over = "members" | "storage" | "ai" | "fair_use";

/** The limits `usage` passes on `plan`. Managed AI that is on, on a plan without it, counts: it has stopped. */
export function overLimits(plan: WorkspacePlan, usage: Usage, freeBytes: number): Over[] {
  const over: Over[] = [];
  if (plan.limits.memberCap !== null && usage.members > plan.limits.memberCap) over.push("members");
  if (plan.limits.fairUseMembers !== null && usage.members > plan.limits.fairUseMembers) over.push("fair_use");
  if (usage.storageBytes > storageLimit(plan, freeBytes)) over.push("storage");
  if (usage.managedAi && !plan.limits.managedAi) over.push("ai");
  return over;
}

/** When older versions start to go after a drop in history, and how many days are kept from then; null when none is near. */
export type HistoryDrop = { readonly at: Date; readonly keptDays: number };

/**
 * Every moment in (from, until] at which the workspace's history gets shorter and versions it has now would go then,
 * in order. History drops only when a change in the log leaves the 90 days, so only those moments are looked at. All of
 * them, not the first: after Team, Starter and Free a few days apart, the second drop needs its own notice in time.
 */
export async function historyDrops(db: Db, workspaceId: string, from: Date, until: Date): Promise<HistoryDrop[]> {
  const drops: HistoryDrop[] = [];
  const { rows } = await db.query<{ at: Date }>(
    `SELECT DISTINCT at + make_interval(days => $4) AS at FROM app.workspace_plan_change
      WHERE workspace_id = $1 AND at + make_interval(days => $4) > $2 AND at + make_interval(days => $4) <= $3 ORDER BY 1`,
    [workspaceId, from, until, HISTORY_HOLD_DAYS],
  );
  for (const { at } of rows) {
    const before = await historyDays(db, workspaceId, new Date(at.getTime() - 1));
    const after = await historyDays(db, workspaceId, at);
    if (after >= before) continue;
    const old = await db.query(
      `SELECT 1 FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id
        WHERE p.workspace_id = $1 AND h.taken_at < $2::timestamptz - make_interval(days => $3) LIMIT 1`,
      [workspaceId, at, after],
    );
    if (old.rowCount !== 0) drops.push({ at, keptDays: after });
  }
  return drops;
}

/** A plan notice's words: the excerpt app.notification keeps, and that the app and the email both read. */
export function noticeExcerpt(about: Over | HistoryDrop, plan: WorkspacePlan, usage?: Usage): string {
  if (typeof about === "object") return `history:${day(about.at)}:${about.keptDays}`;
  if (about === "members" || about === "fair_use") return `${about}:${usage?.members ?? 0}:${about === "members" ? plan.limits.memberCap : plan.limits.fairUseMembers}`;
  return `${about}:${plan.plan}`;
}

const day = (at: Date) => at.toISOString().slice(0, 10);

export type NoticeOptions = {
  readonly now?: Date;
  /** Free's storage, as the server is set up (WORKSPACE_STORAGE_GB). */
  readonly freeStorageBytes: number;
  /** Owners are emailed about history about to go, when the server can send mail. */
  readonly mail?: Transport | null;
  readonly publicUrl?: string;
  /** Only this workspace: after `admin plan`, so a downgrade's notices go at once. */
  readonly workspaceId?: string;
  /**
   * Whether to tell of versions about to go: true unless set. `admin plan` leaves them to the nightly run, which can
   * email owners; recorded here without mail, they would never be emailed.
   */
  readonly history?: boolean;
  /** Where a workspace's failure is reported; the run goes on to the next. */
  readonly log?: (message: string, error: unknown) => void;
};

export type NoticeRun = { readonly told: number; readonly cleared: number; readonly mailed: number; readonly failed: number };

/** Whether a workspace ever had a plan with managed AI: only then is its stopping news. */
export async function hadManagedAi(db: Db, workspaceId: string): Promise<boolean> {
  return (await db.query("SELECT 1 FROM app.workspace_plan_change WHERE workspace_id = $1 AND plan <> 'free' LIMIT 1", [workspaceId])).rowCount !== 0;
}

/**
 * The nightly check: tells owners and admins once about each limit their workspace has passed, and about versions
 * that will go within HISTORY_NOTICE_DAYS, emailing owners about those. A limit the workspace is back within is
 * forgotten, so passing it again tells them again. Each notice is recorded in the transaction that sends it, so two
 * servers running this at once tell nobody twice.
 */
export async function planNotices(pool: pg.Pool, options: NoticeOptions): Promise<NoticeRun> {
  const now = options.now ?? new Date();
  const until = new Date(now.getTime() + HISTORY_NOTICE_DAYS * DAY_MS);
  const { rows } = await pool.query<{ id: string; name: string }>("SELECT id, name FROM app.workspace WHERE ($1::text IS NULL OR id = $1) ORDER BY id", [options.workspaceId ?? null]);
  const log = options.log ?? ((message: string, error: unknown) => console.error(message, error));
  let told = 0;
  let cleared = 0;
  let mailed = 0;
  let failed = 0;
  // One workspace's failure is logged and the rest are still told: a notice it recorded stays recorded.
  for (const w of rows) {
    try {
      const plan = await planOf(pool, w.id, now);
      const usage = await usageOf(pool, w.id);
      // Managed AI stopping is news only to a workspace that had it: a new Free workspace never did.
      const hadAi = await hadManagedAi(pool, w.id);
      const over = overLimits(plan, usage, options.freeStorageBytes).filter((o) => o !== "ai" || hadAi);
      // A failed payment (M7 PR 2) is told like a limit passed: once, and again if it fails again after being paid.
      const pastDue = plan.source === "stripe" && plan.stripeStatus === "past_due";
      const standing = pastDue ? [...over, "past_due"] : over;
      const gone = await pool.query(
        "DELETE FROM app.plan_notice WHERE workspace_id = $1 AND about IN ('members', 'storage', 'ai', 'fair_use', 'past_due') AND NOT (about = ANY($2::text[]))",
        [w.id, standing],
      );
      cleared += gone.rowCount ?? 0;
      for (const about of over) if (await tell(pool, w.id, about, noticeExcerpt(about, plan, usage), now)) told++;
      if (pastDue && (await tell(pool, w.id, "past_due", `past_due:${plan.plan}`, now))) told++;
      // A comp ending within HISTORY_NOTICE_DAYS: owners and admins are told, and owners emailed, once for each end.
      if (plan.source === "comped" && plan.compedUntil !== null && plan.compedUntil <= until && options.history !== false) {
        if (await tell(pool, w.id, `comp_end:${day(plan.compedUntil)}`, `comp_end:${day(new Date(plan.compedUntil.getTime() - 1))}:${plan.plan}`, now)) {
          told++;
          if (options.mail) mailed += await mailOwners(pool, options.mail, w.id, "the comp ending", compMail(w.name, plan.limits.name, plan.compedUntil, options.publicUrl ?? ""), log);
        }
      }
      if (options.history === false) continue;
      for (const drop of await historyDrops(pool, w.id, now, until)) {
        if (!(await tell(pool, w.id, `history:${day(drop.at)}`, noticeExcerpt(drop, plan), now))) continue;
        told++;
        if (options.mail) mailed += await mailOwners(pool, options.mail, w.id, "history", (to) => historyMail(to, w.name, drop, options.publicUrl ?? ""), log);
      }
    } catch (error) {
      failed++;
      log(`server: plan notices for ${w.id} failed`, error);
    }
  }
  return { told, cleared, mailed, failed };
}

/** Records the notice and tells owners and admins, once. Returns whether it went now. */
async function tell(pool: pg.Pool, workspaceId: string, about: string, excerpt: string, now: Date): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const fresh = await client.query("INSERT INTO app.plan_notice (workspace_id, about, at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [workspaceId, about, now]);
    if (fresh.rowCount === 1) {
      await client.query(
        `INSERT INTO app.notification (user_id, workspace_id, page_id, kind, excerpt, created_at)
           SELECT user_id, workspace_id, NULL, 'plan', $2, $3 FROM app.workspace_member WHERE workspace_id = $1 AND removed_at IS NULL AND role IN ('owner', 'admin')`,
        [workspaceId, excerpt, now],
      );
    }
    await client.query("COMMIT");
    return fresh.rowCount === 1;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Emails each owner the message `make` writes for them. A failed email is logged, never retried: the notice stays in the inbox, and the other owners are still emailed. */
async function mailOwners(pool: pg.Pool, mail: Transport, workspaceId: string, about: string, make: (to: string) => { to: string; subject: string; text: string }, log: (message: string, error: unknown) => void): Promise<number> {
  const { rows } = await pool.query<{ email: string }>(
    `SELECT u.email FROM app.workspace_member m JOIN auth."user" u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.removed_at IS NULL AND m.role = 'owner' ORDER BY u.email`,
    [workspaceId],
  );
  let sent = 0;
  for (const { email } of rows) {
    try {
      await mail.send(make(email));
      sent++;
    } catch (error) {
      log(`server: emailing an owner of ${workspaceId} about ${about} failed`, error);
    }
  }
  return sent;
}

/** The email to owners two weeks before a comp ends (docs/design/m7-beta.md, "Comped plans for partners"). */
export function compMail(workspace: string, planName: string, until: Date, publicUrl: string): (to: string) => { to: string; subject: string; text: string } {
  const last = day(new Date(until.getTime() - 1));
  return (to) => ({
    to,
    subject: `${workspace}: the free ${planName} plan ends after ${last}`,
    text: [
      `${workspace} has been on ${planName} for free. That ends after ${last}, and the workspace moves to Free's limits then.`,
      "",
      "Nothing is deleted. Above Free's limits, nobody else can join as a member, uploads and imports stop, and managed AI stops; page history older than Free keeps goes 90 days later, with another notice first.",
      "",
      `To keep ${planName}, an owner can buy it on the workspace's plan page: ${publicUrl}/plan`,
    ].join("\n"),
  });
}

export function historyMail(to: string, workspace: string, drop: HistoryDrop, publicUrl: string): { to: string; subject: string; text: string } {
  return {
    to,
    subject: `${workspace}: older page history goes on ${day(drop.at)}`,
    text: [
      `${workspace}'s plan keeps ${drop.keptDays} days of page history now. Older versions were kept for ${HISTORY_HOLD_DAYS} days after the plan changed; that ends on ${day(drop.at)}, and versions older than ${drop.keptDays} days will be deleted then.`,
      "",
      "Pages themselves aren't affected, only their earlier versions, and removed files that only those versions show. To keep them, an owner can change the workspace's plan before then.",
      "",
      `The workspace's plan: ${publicUrl}/plan`,
    ].join("\n"),
  };
}

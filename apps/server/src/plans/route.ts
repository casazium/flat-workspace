import { monthOf } from "../ai/meter.ts";
import { may, type Role } from "@workspace/access";
import { PLAN_LIMITS, type PlanId } from "@workspace/schema/plans";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Session } from "../accounts.ts";
import { BillingError, customerOf, SELF_SERVE, type Billing } from "../stripe/billing.ts";
import { hadManagedAi, historyDays, isLive, overLimits, planOf, storageLimit, usageOf, type Over, type Source } from "./plans.ts";

/**
 * The plan screen's one read (M7 PR 1): the workspace's plan, what it allows, what the workspace uses, and what it is
 * over. Owners and admins see it; buying comes with Stripe (M7 PR 2). The invite screen reads the plan's name and cap from it.
 */
export type PlanDeps = {
  readonly pool: pg.Pool;
  readonly session: (request: FastifyRequest) => Promise<Session & { role: Role }>;
  /** Free's storage, as the server is set up (WORKSPACE_STORAGE_GB). */
  readonly freeStorageBytes: number;
  /** Stripe (M7 PR 2), or null when billing is off: no buying, and the plan is changed by us. */
  readonly billing?: Billing | null;
  readonly now?: () => Date;
};

/** What the plan screen needs to buy and manage the plan (M7 PR 2). */
export type BillingView = {
  /** Whether this server takes payments at all. */
  enabled: boolean;
  /** Whether the person asking may buy and manage: owners, when billing is on. */
  canManage: boolean;
  /** A Stripe plan's subscription status; null for a comped or Free workspace with no subscription. */
  status: string | null;
  /** When the period paid for ends: the renewal, or the end of a plan cancelled at its period's end. */
  periodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  /** Whether the workspace has a Stripe customer, so the portal has something to show. */
  hasCustomer: boolean;
  /** Whether a subscription gives the plan now: buying again is then refused, and the portal changes it. */
  live: boolean;
  /** The plans the screen sells, with their prices from the plans module. */
  offers: { plan: PlanId; name: string; monthlyCents: number }[];
  /**
   * Managed AI's money (M7 PR 3): whether the workspace is billed for it (paying through Stripe) or we pay (comped),
   * what it has used this UTC month, and what it used that hasn't gone on an invoice yet. Null on a plan without it.
   */
  ai: { billed: boolean; monthMicros: number; unbilledMicros: number } | null;
};

export type PlanView = {
  plan: PlanId;
  name: string;
  source: Source;
  compedUntil: string | null;
  limits: { memberCap: number | null; fairUseMembers: number | null; storageBytes: number; historyDays: number; managedAi: boolean };
  /** `removedBytes`: the part of `storageBytes` only removed files hold, which comes back once they are deleted (decision 0151). A total, never names: one may be from someone's Private page. */
  usage: { members: number; guests: number; storageBytes: number; removedBytes: number };
  /** Members who can still join: null without a cap. */
  seatsLeft: number | null;
  /** Days of history kept now, which is longer than the plan's for 90 days after a drop (HISTORY_HOLD_DAYS). */
  historyKeptDays: number;
  over: Over[];
  billing: BillingView;
};

class PlanRefusal extends Error {
  override name = "PlanRefusal";
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export async function planView(pool: pg.Pool, workspaceId: string, freeStorageBytes: number, now: Date, billing: { enabled: boolean; owner: boolean } = { enabled: false, owner: false }): Promise<PlanView> {
  const plan = await planOf(pool, workspaceId, now);
  const usage = await usageOf(pool, workspaceId);
  const cap = plan.limits.memberCap;
  // As the notices: managed AI stopping is said only to a workspace that had it. The limits still say Free has none.
  const hadAi = await hadManagedAi(pool, workspaceId);
  const over = overLimits(plan, usage, freeStorageBytes).filter((o) => o !== "ai" || hadAi);
  return {
    plan: plan.plan,
    name: plan.limits.name,
    source: plan.source,
    compedUntil: plan.compedUntil?.toISOString() ?? null,
    limits: {
      memberCap: cap,
      fairUseMembers: plan.limits.fairUseMembers,
      storageBytes: storageLimit(plan, freeStorageBytes),
      historyDays: plan.limits.historyDays,
      managedAi: plan.limits.managedAi,
    },
    usage: { members: usage.members, guests: usage.guests, storageBytes: usage.storageBytes, removedBytes: usage.removedBytes },
    seatsLeft: cap === null ? null : Math.max(0, cap - usage.members),
    historyKeptDays: Math.max(plan.limits.historyDays, await historyDays(pool, workspaceId, now)),
    over,
    billing: await billingView(pool, workspaceId, billing, plan.limits.managedAi, now),
  };
}

async function billingView(pool: pg.Pool, workspaceId: string, { enabled, owner }: { enabled: boolean; owner: boolean }, managedAi: boolean, now: Date): Promise<BillingView> {
  const { rows } = await pool.query<{ source: Source; stripe_status: string | null; period_end: Date | null; cancel_at_period_end: boolean }>(
    "SELECT source, stripe_status, period_end, cancel_at_period_end FROM app.workspace_plan WHERE workspace_id = $1",
    [workspaceId],
  );
  const stripe = rows[0]?.source === "stripe" ? rows[0] : null;
  const billed = isLive(stripe?.stripe_status);
  const spent = await pool.query<{ month: string; unbilled: string }>(
    `SELECT coalesce(sum(coalesce(charged_micros, reserved_micros)) FILTER (WHERE month = $2 AND payer = $3), 0)::text AS month,
            coalesce(sum(coalesce(charged_micros, reserved_micros)) FILTER (WHERE payer = 'customer' AND billed_id IS NULL), 0)::text AS unbilled
       FROM app.ai_usage WHERE workspace_id = $1`,
    [workspaceId, monthOf(now), billed ? "customer" : "us"],
  );
  const unbilledMicros = Number(spent.rows[0]!.unbilled);
  return {
    enabled,
    canManage: enabled && owner,
    status: stripe?.stripe_status ?? null,
    periodEnd: stripe?.period_end?.toISOString() ?? null,
    cancelAtPeriodEnd: stripe?.cancel_at_period_end ?? false,
    hasCustomer: (await customerOf(pool, workspaceId)) !== null,
    live: isLive(stripe?.stripe_status),
    offers: SELF_SERVE.map((plan) => ({ plan, name: PLAN_LIMITS[plan].name, monthlyCents: PLAN_LIMITS[plan].monthlyCents })),
    // A plan without managed AI still shows what is left to bill from when it had it.
    ai: managedAi || unbilledMicros > 0 ? { billed, monthMicros: Number(spent.rows[0]!.month), unbilledMicros } : null,
  };
}

export function registerPlan(app: FastifyInstance, deps: PlanDeps): void {
  const now = deps.now ?? (() => new Date());
  app.get("/api/plan", async (request, reply): Promise<PlanView> => {
    const s = await deps.session(request);
    if (!may(s.role, "manageMembers")) throw new PlanRefusal(403, "only owners and admins see the workspace's plan");
    reply.header("cache-control", "no-store");
    return planView(deps.pool, s.workspaceId, deps.freeStorageBytes, now(), { enabled: deps.billing != null, owner: s.role === "owner" });
  });

  // Buying and managing (M7 PR 2): owners only. Each answers with the Stripe page to go to. They take a JSON body, as
  // every other change here does, which with SameSite cookies keeps another site from posting them.
  const owner = async (request: FastifyRequest) => {
    const s = await deps.session(request);
    if (s.role !== "owner") throw new PlanRefusal(403, "only owners buy and change the workspace's plan");
    if (deps.billing == null) throw new PlanRefusal(404, "this server doesn't take payments: write to us to change the plan");
    return { s, billing: deps.billing };
  };
  const refused = (error: unknown): never => {
    if (error instanceof BillingError) throw new PlanRefusal(error.statusCode, error.message);
    throw error;
  };
  app.post<{ Body: { plan: PlanId } }>(
    "/api/plan/checkout",
    { schema: { body: { type: "object", required: ["plan"], additionalProperties: false, properties: { plan: { type: "string", enum: ["free", "starter", "team", "business"] } } } } },
    async (request, reply) => {
      const { s, billing } = await owner(request);
      const name = await workspaceName(deps.pool, s.workspaceId);
      reply.header("cache-control", "no-store");
      return { url: await billing.startCheckout(s.workspaceId, name, request.body.plan).catch(refused) };
    },
  );
  app.post("/api/plan/portal", { schema: { body: { type: "object", additionalProperties: false, properties: {} } } }, async (request, reply) => {
    const { s, billing } = await owner(request);
    reply.header("cache-control", "no-store");
    return { url: await billing.openPortal(s.workspaceId).catch(refused) };
  });
}

async function workspaceName(pool: pg.Pool, workspaceId: string): Promise<string> {
  const { rows } = await pool.query<{ name: string }>("SELECT name FROM app.workspace WHERE id = $1", [workspaceId]);
  return rows[0]?.name ?? workspaceId;
}

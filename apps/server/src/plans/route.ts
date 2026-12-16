import { may, type Role } from "@workspace/access";
import type { PlanId } from "@workspace/schema/plans";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Session } from "../accounts.ts";
import { hadManagedAi, historyDays, overLimits, planOf, storageLimit, usageOf, type Over, type Source } from "./plans.ts";

/**
 * The plan screen's one read (M7 PR 1): the workspace's plan, what it allows, what the workspace uses, and what it is
 * over. Owners and admins see it; buying comes with Stripe (M7 PR 2). The invite screen reads the plan's name and cap from it.
 */
export type PlanDeps = {
  readonly pool: pg.Pool;
  readonly session: (request: FastifyRequest) => Promise<Session & { role: Role }>;
  /** Free's storage, as the server is set up (WORKSPACE_STORAGE_GB). */
  readonly freeStorageBytes: number;
  readonly now?: () => Date;
};

export type PlanView = {
  plan: PlanId;
  name: string;
  source: Source;
  compedUntil: string | null;
  limits: { memberCap: number | null; fairUseMembers: number | null; storageBytes: number; historyDays: number; managedAi: boolean };
  usage: { members: number; guests: number; storageBytes: number };
  /** Members who can still join: null without a cap. */
  seatsLeft: number | null;
  /** Days of history kept now, which is longer than the plan's for 90 days after a drop (HISTORY_HOLD_DAYS). */
  historyKeptDays: number;
  over: Over[];
};

class PlanRefusal extends Error {
  override name = "PlanRefusal";
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export async function planView(pool: pg.Pool, workspaceId: string, freeStorageBytes: number, now: Date): Promise<PlanView> {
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
    usage: { members: usage.members, guests: usage.guests, storageBytes: usage.storageBytes },
    seatsLeft: cap === null ? null : Math.max(0, cap - usage.members),
    historyKeptDays: Math.max(plan.limits.historyDays, await historyDays(pool, workspaceId, now)),
    over,
  };
}

export function registerPlan(app: FastifyInstance, deps: PlanDeps): void {
  const now = deps.now ?? (() => new Date());
  app.get("/api/plan", async (request, reply): Promise<PlanView> => {
    const s = await deps.session(request);
    if (!may(s.role, "manageMembers")) throw new PlanRefusal(403, "only owners and admins see the workspace's plan");
    reply.header("cache-control", "no-store");
    return planView(deps.pool, s.workspaceId, deps.freeStorageBytes, now());
  });
}

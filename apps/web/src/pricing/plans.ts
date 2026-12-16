import { PLAN_IDS, PLAN_LIMITS, PRICES_AS_OF } from "@workspace/schema/plans";

/**
 * The plans as the pricing calculator prices them, from the one module the server enforces too (@workspace/schema/plans;
 * decision 0088). Prices are in cents per month; a plan's members limit counts members only, because every plan includes
 * unlimited guests. Team's limit is its fair use: above it a workspace moves to Business.
 */
export type Plan = { id: "free" | "starter" | "team" | "business"; name: string; monthlyCents: number; maxMembers: number };

export { PRICES_AS_OF };

export const PLANS: readonly Plan[] = Object.freeze(
  PLAN_IDS.map((id) => {
    const p = PLAN_LIMITS[id];
    return { id, name: p.name, monthlyCents: p.monthlyCents, maxMembers: p.memberCap ?? p.fairUseMembers ?? Number.POSITIVE_INFINITY };
  }),
);

/**
 * Our proposed plans (docs/research/proposal-v3.md, "Pricing model"). These are proposals to test in partner
 * interviews, so changing a price is an edit here and nowhere else. Prices are in cents per month; a plan's members
 * limit counts members only, because every plan includes unlimited guests.
 */
export type Plan = { id: "free" | "starter" | "team" | "business"; name: string; monthlyCents: number; maxMembers: number };

export const PRICES_AS_OF = "2026-11-22";

export const PLANS: readonly Plan[] = Object.freeze([
  { id: "free", name: "Free", monthlyCents: 0, maxMembers: 3 },
  { id: "starter", name: "Starter", monthlyCents: 3_900, maxMembers: 10 },
  // Unlimited, with fair use to 100 members; above that a workspace moves to Business.
  { id: "team", name: "Team", monthlyCents: 9_900, maxMembers: 100 },
  { id: "business", name: "Business", monthlyCents: 24_900, maxMembers: Number.POSITIVE_INFINITY },
]);

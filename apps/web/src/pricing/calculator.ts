import { PLANS, type Plan } from "./plans.ts";

/**
 * The flat-price calculator (docs/design/partner-demo.md, 1a). All money is whole cents, so no comparison depends on
 * floating point. A team's current cost is every paid seat (members plus guests who need one) times its seat price;
 * ours is the plan that fits its members, whatever its guests.
 */

export const LIMITS = Object.freeze({ maxMembers: 500, maxGuests: 5_000, maxSeatCents: 100_000 });

export type Inputs = { members: number; guests: number; seatCents: number };
export type Parsed = { ok: true; inputs: Inputs } | { ok: false; errors: Partial<Record<keyof Inputs, string>> };

/** The plan that fits a number of members: the cheapest whose limit covers them. */
export function fittedPlan(members: number): Plan {
  if (!Number.isSafeInteger(members) || members < 1) throw new RangeError("members must be a whole number of at least 1");
  return PLANS.find((plan) => members <= plan.maxMembers)!;
}

/** What the team pays now, per month, in cents. */
export const currentCents = ({ members, guests, seatCents }: Inputs): number => (members + guests) * seatCents;

export type Comparison = { plan: Plan; currentCents: number; oursCents: number; savingCents: number };

export function compare(inputs: Inputs): Comparison {
  const plan = fittedPlan(inputs.members);
  const now = currentCents(inputs);
  return { plan, currentCents: now, oursCents: plan.monthlyCents, savingCents: now - plan.monthlyCents };
}

/**
 * The fewest paid seats at which a plan costs less than paying per seat: the smallest N with N × seat > plan. An exact
 * division is a tie, not a saving. Null when the seat price is zero: then nothing is cheaper.
 */
export function cheaperFrom(planCents: number, seatCents: number): number | null {
  if (seatCents <= 0) return null;
  return Math.floor(planCents / seatCents) + 1;
}

export type Verdict = "cheaper" | "same" | "dearer";
export type Range = { from: number; to: number; verdict: Verdict };

/**
 * For every team size from 1 to `upTo` members (with the same guests), whether the fitted plan is cheaper, the same or
 * dearer than paying per seat, as runs of equal verdicts. Our cost is a step function, so it can cross the per-seat
 * cost more than once: at $5 a seat, cheaper at 8 to 10 members, dearer at 11 to 19, cheaper from 20.
 */
export function ranges(guests: number, seatCents: number, upTo: number): Range[] {
  const out: Range[] = [];
  for (let members = 1; members <= upTo; members++) {
    const { savingCents } = compare({ members, guests, seatCents });
    const verdict: Verdict = savingCents > 0 ? "cheaper" : savingCents === 0 ? "same" : "dearer";
    const last = out[out.length - 1];
    if (last !== undefined && last.verdict === verdict) last.to = members;
    else out.push({ from: members, to: members, verdict });
  }
  return out;
}

/** The chart's range of team sizes: wide enough to show the Business step, and the team, but no wider than allowed. */
export const chartUpTo = (members: number): number => Math.min(LIMITS.maxMembers, Math.max(120, 2 * members));

const WHOLE = /^\s*\d+\s*$/;
const MONEY = /^\s*\$?\s*(\d+)(?:\.(\d{1,2}))?\s*$/;

/** A price per seat in dollars ("20", "$9.90", "9.9") as cents, or null if it isn't one. */
export function parseCents(text: string): number | null {
  const match = MONEY.exec(text);
  if (match === null) return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) ? cents : null;
}

/** Reads the three inputs, from the form or the URL, with a message for each that isn't usable. */
export function parseInputs(raw: { members?: string | null; guests?: string | null; seat?: string | null }): Parsed {
  const errors: Partial<Record<keyof Inputs, string>> = {};
  const whole = (text: string | null | undefined, min: number, max: number, what: string, key: keyof Inputs): number => {
    const value = (text ?? "").trim() === "" && key === "guests" ? 0 : WHOLE.test(text ?? "") ? Number(text) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max) errors[key] = `${what} must be a whole number from ${min} to ${max.toLocaleString("en-US")}.`;
    return value;
  };
  const members = whole(raw.members, 1, LIMITS.maxMembers, "Members", "members");
  const guests = whole(raw.guests, 0, LIMITS.maxGuests, "Guests", "guests");
  const seatCents = parseCents(raw.seat ?? "");
  if (seatCents === null || seatCents > LIMITS.maxSeatCents) errors.seatCents = `The price per seat must be an amount from $0 to $${(LIMITS.maxSeatCents / 100).toLocaleString("en-US")}, like 12 or 9.90.`;
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, inputs: { members, guests, seatCents: seatCents! } };
}

/** Cents as dollars for display: whole dollars without cents, otherwise two places. */
export function dollars(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  return abs % 100 === 0 ? `${sign}$${whole}` : `${sign}$${whole}.${String(abs % 100).padStart(2, "0")}`;
}

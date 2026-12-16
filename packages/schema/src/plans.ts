/**
 * The plans and what each allows (docs/design/m7-beta.md, "Plans and their limits"; decision 0088). One module, read
 * by the API server, which enforces the limits, and by the web app, which shows them and prices them in the pricing
 * calculator. Changing a price or a limit is an edit here and nowhere else.
 *
 * Prices are in cents a month. Guests never count as members: every plan includes unlimited guests.
 */
export const PLAN_IDS = ["free", "starter", "team", "business"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

const GB = 1024 ** 3;

export type PlanLimits = {
  readonly id: PlanId;
  readonly name: string;
  readonly monthlyCents: number;
  /** Members allowed, owners and admins included; null for no cap. */
  readonly memberCap: number | null;
  /** Above this many members the plan's fair use is passed: a notice, never a block. Null for none. */
  readonly fairUseMembers: number | null;
  /** What the workspace may store, attachments and imports together. */
  readonly storageBytes: number;
  /** How long page history is kept. */
  readonly historyDays: number;
  /** Whether the workspace may use managed AI, billed at cost plus 10%. Without it, its own key or endpoint only. */
  readonly managedAi: boolean;
};

/** When the prices were last changed (the limits were set on 2026-12-16, by the M7 plan). */
export const PRICES_AS_OF = "2026-11-22";

export const PLAN_LIMITS: Readonly<Record<PlanId, PlanLimits>> = Object.freeze({
  free: { id: "free", name: "Free", monthlyCents: 0, memberCap: 3, fairUseMembers: null, storageBytes: 2 * GB, historyDays: 7, managedAi: false },
  starter: { id: "starter", name: "Starter", monthlyCents: 3_900, memberCap: 10, fairUseMembers: null, storageBytes: 50 * GB, historyDays: 30, managedAi: true },
  team: { id: "team", name: "Team", monthlyCents: 9_900, memberCap: null, fairUseMembers: 100, storageBytes: 250 * GB, historyDays: 365, managedAi: true },
  business: { id: "business", name: "Business", monthlyCents: 24_900, memberCap: null, fairUseMembers: null, storageBytes: 1024 * GB, historyDays: 365, managedAi: true },
});

export const isPlanId = (value: unknown): value is PlanId => typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);

/** Roles counted as members against a plan's cap: everyone but guests. */
export const COUNTED_ROLES = ["owner", "admin", "member"] as const;
export const countsAsMember = (role: string | null | undefined): boolean => role !== null && role !== undefined && (COUNTED_ROLES as readonly string[]).includes(role);

/**
 * How long older versions are kept after a plan's history gets shorter: a downgrade, a lapsed payment or an ended comp
 * deletes nothing older for this long, and owners are told HISTORY_NOTICE_DAYS before anything goes.
 */
export const HISTORY_HOLD_DAYS = 90;
export const HISTORY_NOTICE_DAYS = 14;

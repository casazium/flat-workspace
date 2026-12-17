import { isPlanId, PLAN_LIMITS, type PlanId } from "@workspace/schema/plans";
import type pg from "pg";
import { deletedAt, isDeleted } from "../deletion/deletion.ts";
import { isLive, planNotices, type ChangeBy } from "../plans/plans.ts";
import { lockWorkspaces } from "../upload/store.ts";
import type { StripeApi, Subscription } from "./api.ts";
import { createAiBilling } from "./ai-billing.ts";
import { customerOf, withBillingLock, workspaceOfCustomer } from "./db.ts";

export { customerOf, workspaceOfCustomer } from "./db.ts";

/**
 * Paying through Stripe (M7 PR 2; docs/design/m7-beta.md, "Paying: Stripe Checkout and the customer portal"; decision
 * 0089). Stripe keeps the subscription; this module keeps the workspace's plan in step with it.
 *
 * - **Customer first:** a workspace's one Stripe customer is made by us and stored before anything else is asked of
 *   Stripe, so every event maps to its workspace through our own ids.
 * - **Checkout:** one open session at a time, and none for a workspace that already pays: it gets the portal.
 * - **Sync:** every event, and the nightly check, re-read the customer's subscriptions from Stripe and write the plan
 *   they give. Payloads are never trusted for state, so events in any order end in Stripe's current state.
 * - **One lock:** each checkout and each sync holds the workspace's billing lock for its Stripe calls and its write, so
 *   two of them never interleave. It isn't the access lock, which is taken only for the write at the end: a slow Stripe
 *   never holds up joins and uploads.
 */
export type BillingDeps = {
  readonly pool: pg.Pool;
  readonly stripe: StripeApi;
  readonly publicUrl: string;
  /** Free's storage, as the server is set up, for the notices a plan change sends. */
  readonly freeStorageBytes: number;
  /** Tells whoever runs the server of something a person must look at. */
  readonly alert?: (subject: string, text: string) => Promise<void>;
  readonly log?: (message: string, error?: unknown) => void;
};

/** Plans the plan screen sells. Business is sold only through a link the operator makes (question 1). */
export const SELF_SERVE: readonly PlanId[] = ["starter", "team"];

export const lookupKey = (plan: PlanId): string => `flat_${plan}_monthly`;
/** The plan a subscription's price is for: its metadata first, which survives a newer price taking the lookup key, then the key. */
export function planOfSubscription(s: Pick<Subscription, "plan" | "lookupKey">): PlanId | null {
  if (isPlanId(s.plan) && s.plan !== "free") return s.plan;
  return planOfLookupKey(s.lookupKey);
}

export function planOfLookupKey(key: string | null): PlanId | null {
  const m = /^flat_([a-z]+)_monthly$/.exec(key ?? "");
  return m !== null && isPlanId(m[1]) && m[1] !== "free" ? m[1] : null;
}

/** How long a second subscription may follow the first and still count as made by mistake, at once: refunded in full. */
export const RACE_SECONDS = 24 * 60 * 60;
const PRICE_CACHE_MS = 10 * 60 * 1000;

export class BillingError extends Error {
  override name = "BillingError";
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

type PlanRow = { plan: PlanId; source: "free" | "stripe" | "comped"; subscription_id: string | null; stripe_status: string | null; period_end: Date | null; cancel_at_period_end: boolean };

/** What a sync did. `workspaceId` is null for a customer we don't know. */
export type SyncResult = { readonly workspaceId: string | null; readonly changed: boolean; readonly plan: PlanId | null; readonly status: string | null };

export type Billing = {
  /** The workspace's Stripe customer, made and stored first if it has none. */
  ensureCustomer(workspaceId: string, name: string): Promise<string>;
  /** A Checkout page for `plan`; `operator` allows Business (`admin checkout`). Returns its address. */
  startCheckout(workspaceId: string, name: string, plan: PlanId, options?: { operator?: boolean }): Promise<string>;
  /** A portal page for the workspace's customer. */
  openPortal(workspaceId: string): Promise<string>;
  /** Re-reads a customer's subscriptions and writes the plan they give. Calls for one customer at once share one run. */
  syncCustomer(customerId: string, by?: ChangeBy): Promise<SyncResult>;
  /** `invoice.created`: managed AI's lines on a renewal invoice (M7 PR 3). Returns how many it holds. */
  billRenewal(invoiceId: string): Promise<number>;
  /**
   * A deleted workspace's subscription is cancelled now, with no refund (M7 PR 4), and the managed AI it hasn't been
   * billed for goes on a final invoice, unless a request is still running: then the nightly check makes it. Every sync
   * cancels a deleted workspace's subscriptions too, so a cancellation that fails here is made by the next event or night.
   */
  endWorkspace(workspaceId: string): Promise<void>;
  /** The nightly check: every customer synced, then its managed AI billed as needed, each on its own. */
  checkAll(): Promise<{ checked: number; changed: number; failed: number }>;
};

export function createBilling(deps: BillingDeps): Billing {
  const { pool, stripe } = deps;
  const log = deps.log ?? ((message: string, error?: unknown) => console.error(message, error ?? ""));
  const alert = async (subject: string, text: string) => {
    log(`server: billing: ${subject}`);
    try {
      await deps.alert?.(subject, text);
    } catch (error) {
      log("server: billing: telling the operator failed", error);
    }
  };

  const ai = createAiBilling({ pool, stripe, alert, log });

  let prices: { at: number; ids: Map<string, string> } | null = null;
  async function priceFor(plan: PlanId): Promise<string> {
    if (prices === null || Date.now() - prices.at > PRICE_CACHE_MS || !prices.ids.has(lookupKey(plan))) {
      prices = { at: Date.now(), ids: await stripe.prices((["starter", "team", "business"] as const).map(lookupKey)) };
    }
    const id = prices.ids.get(lookupKey(plan));
    if (id === undefined) throw new BillingError(503, `${PLAN_LIMITS[plan].name} has no price in Stripe yet: run admin stripe-setup`);
    return id;
  }

  async function ensureCustomer(workspaceId: string, name: string): Promise<string> {
    const known = await customerOf(pool, workspaceId);
    if (known !== null) return known;
    // Its own transaction, committed before any Checkout is made for it: a customer Stripe has is always one we know.
    return withBillingLock(pool, workspaceId, async (client) => {
      const again = await customerOf(client, workspaceId);
      if (again !== null) return again;
      const found = await client.query("SELECT 1 FROM app.workspace WHERE id = $1", [workspaceId]);
      if (found.rowCount === 0) throw new BillingError(404, `no workspace ${workspaceId}`);
      const id = await stripe.createCustomer(workspaceId, name, `customer:${workspaceId}`);
      await client.query("INSERT INTO app.billing_customer (workspace_id, customer_id) VALUES ($1, $2)", [workspaceId, id]);
      return id;
    });
  }

  // One run per customer at a time, and callers arriving while one runs share the next: it starts after they arrived,
  // so it reads what their event changed. A burst of events holds one connection per customer, not one per event.
  // A run shared by an event and the nightly check is the event's, so the log and the plan's history say "stripe".
  const runs = new Map<string, { tail: Promise<unknown>; waiting: Promise<SyncResult> | null; by: ChangeBy }>();
  function coalesced(customerId: string, by: ChangeBy): Promise<SyncResult> {
    const entry = runs.get(customerId) ?? { tail: Promise.resolve(), waiting: null, by };
    if (entry.waiting !== null) {
      if (by !== "check") entry.by = by;
      return entry.waiting;
    }
    entry.by = by;
    const run = entry.tail.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      entry.waiting = null;
      return sync(customerId, entry.by);
    });
    entry.waiting = run;
    entry.tail = run;
    runs.set(customerId, entry);
    void run.then(
      () => runs.get(customerId)?.tail === run && runs.delete(customerId),
      () => runs.get(customerId)?.tail === run && runs.delete(customerId),
    );
    return run;
  }

  async function sync(customerId: string, by: ChangeBy): Promise<SyncResult> {
    const workspaceId = await workspaceOfCustomer(pool, customerId);
    if (workspaceId === null) {
      // Not ours, or made outside the server. Nothing is written; one naming a workspace is worth a look.
      log(`server: billing: an event for customer ${customerId}, which is no workspace's`);
      return { workspaceId: null, changed: false, plan: null, status: null };
    }
    // Told after the transaction, so a slow email never holds the locks.
    const later: [string, string][] = [];
    const result = await withBillingLock(pool, workspaceId, async (client) => {
      let subs = await stripe.subscriptions(customerId);
      // A deleted workspace pays for nothing more: whatever is still live is ended now, without a refund (M7 PR 4). One
      // bought after the deletion (a Checkout opened before it and finished later) bought nothing, so it's refunded.
      const ending = subs.filter((s) => isLive(s.status));
      const gone = ending.length > 0 ? await deletedAt(client, workspaceId) : null;
      if (gone !== null) {
        for (const s of ending) {
          await stripe.cancelSubscription(s.id, false, "workspace deleted");
          if (s.created * 1000 < gone.getTime() || s.latestInvoice === null) continue;
          const refunded = await stripe.refundInvoice(s.latestInvoice);
          later.push([
            `refunded a subscription bought for deleted workspace ${workspaceId}`,
            `Workspace ${workspaceId} was deleted before its subscription ${s.id} was bought. It was cancelled, and ${refunded} payment(s) on its invoice ${s.latestInvoice} refunded. Check the customer in Stripe's dashboard.`,
          ]);
        }
        subs = await stripe.subscriptions(customerId);
      }
      const live = subs.filter((s) => isLive(s.status));
      const current = live[0] ?? null;
      for (const other of live.slice(1)) await settleDuplicate(workspaceId, current!, other);
      // The access lock last, for the write only, so seats are never counted against a plan being changed.
      await lockWorkspaces(client, [workspaceId]);
      const { rows } = await client.query<PlanRow>(
        "SELECT plan, source, subscription_id, stripe_status, period_end, cancel_at_period_end FROM app.workspace_plan WHERE workspace_id = $1 FOR UPDATE",
        [workspaceId],
      );
      const row = rows[0] ?? null;
      const chosen = current ?? lapsed(subs, row);
      if (chosen === null) return { workspaceId, changed: false, plan: row?.plan ?? "free", status: row?.stripe_status ?? null };
      let plan: PlanId = "free";
      if (isLive(chosen.status)) {
        const named = planOfSubscription(chosen);
        if (named === null) {
          // A price we don't know (a mistake in the dashboard): the plan stays as it is, and someone is told.
          later.push([`unknown price on ${chosen.id}`, `Subscription ${chosen.id} of workspace ${workspaceId} (customer ${customerId}) has a price that names no plan (lookup key ${JSON.stringify(chosen.lookupKey)}, metadata plan ${JSON.stringify(chosen.plan)}). The workspace's plan was left as it was.`]);
          return { workspaceId, changed: false, plan: row?.plan ?? "free", status: row?.stripe_status ?? null };
        }
        plan = named;
      }
      const periodEnd = chosen.periodEnd === null ? null : new Date(chosen.periodEnd * 1000);
      const same =
        row !== null &&
        row.source === "stripe" &&
        row.plan === plan &&
        row.subscription_id === chosen.id &&
        row.stripe_status === chosen.status &&
        row.cancel_at_period_end === chosen.cancelAtPeriodEnd &&
        (row.period_end?.getTime() ?? null) === (periodEnd?.getTime() ?? null);
      if (same) return { workspaceId, changed: false, plan, status: chosen.status };
      const now = new Date();
      await client.query(
        `INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status, period_end, comped_until, subscription_id, cancel_at_period_end, updated_at)
           VALUES ($1, $2, 'stripe', $3, $4, NULL, $5, $6, $7)
         ON CONFLICT (workspace_id) DO UPDATE SET plan = $2, source = 'stripe', stripe_status = $3, period_end = $4, comped_until = NULL, subscription_id = $5, cancel_at_period_end = $6, updated_at = $7`,
        [workspaceId, plan, chosen.status, periodEnd, chosen.id, chosen.cancelAtPeriodEnd, now],
      );
      // The log, which history is kept by, records changes of plan or of where it came from, not every renewal.
      if (row === null || row.plan !== plan || row.source !== "stripe") {
        await client.query("INSERT INTO app.workspace_plan_change (workspace_id, at, plan, source, history_days, made_by) VALUES ($1, $2, $3, 'stripe', $4, $5)", [
          workspaceId,
          now,
          plan,
          PLAN_LIMITS[plan].historyDays,
          by,
        ]);
      }
      if (by === "check") log(`server: billing: the nightly check corrected ${workspaceId}: ${row?.plan ?? "free"} (${row?.source ?? "none"}, ${row?.stripe_status ?? "-"}) is now ${plan} (stripe, ${chosen.status})`);
      return { workspaceId, changed: true, plan, status: chosen.status };
    });
    for (const [subject, text] of later) await alert(subject, text);
    if (result.changed) {
      // Limits passed and a failed payment are told at once, as after `admin plan`; history's notices stay nightly, with their email.
      await planNotices(pool, { workspaceId, freeStorageBytes: deps.freeStorageBytes, history: false, log }).catch((error: unknown) => log(`server: billing: notices for ${workspaceId} failed`, error));
    }
    return result;
  }

  /**
   * With nothing live, which subscription the row should show, or null to leave it: the one the Stripe row names, or
   * for a workspace with no plan of its own (no row, or Free) the newest. Never over a comp: a workspace comped after
   * its subscription lapsed keeps its comp.
   */
  function lapsed(subs: readonly Subscription[], row: PlanRow | null): Subscription | null {
    if (subs.length === 0) return null;
    if (row === null || row.source === "free") return subs[0]!;
    if (row.source === "stripe") return subs.find((s) => s.id === row.subscription_id) ?? subs[0]!;
    return null;
  }

  /**
   * A second live subscription for one workspace: the newest is kept. One made within RACE_SECONDS of it (two Checkouts
   * at once) is refunded in full and cancelled without proration; an older one that ran on its own is cancelled with
   * its unused time credited. The refund goes first and is safe to repeat, so a run that fails halfway finishes next time.
   */
  async function settleDuplicate(workspaceId: string, kept: Subscription, other: Subscription): Promise<void> {
    const race = kept.created - other.created <= RACE_SECONDS;
    let refunded = 0;
    if (race && other.latestInvoice !== null) refunded = await stripe.refundInvoice(other.latestInvoice);
    await stripe.cancelSubscription(other.id, !race);
    await alert(
      `a second subscription for ${workspaceId}`,
      `Workspace ${workspaceId} had two live subscriptions. ${kept.id} was kept; ${other.id} was cancelled${race ? `, and ${refunded} payment(s) on its invoice ${other.latestInvoice ?? "(none)"} refunded` : ", with its unused time credited to the customer"}. Check the customer in Stripe's dashboard.`,
    );
  }

  return {
    ensureCustomer,
    async startCheckout(workspaceId, name, plan, { operator = false } = {}) {
      if (plan === "free") throw new BillingError(400, "Free has nothing to buy");
      if (!operator && !SELF_SERVE.includes(plan)) throw new BillingError(400, `${PLAN_LIMITS[plan].name} is bought through a link we send: write to us`);
      if (await isDeleted(pool, workspaceId)) throw new BillingError(409, "this workspace is deleted: nothing can be bought for it");
      const price = await priceFor(plan);
      const customer = await ensureCustomer(workspaceId, name);
      return withBillingLock(pool, workspaceId, async () => {
        // Stripe's word, not our row's, which lags its webhook by a moment.
        const subs = await stripe.subscriptions(customer);
        if (subs.some((s) => isLive(s.status))) throw new BillingError(409, "this workspace already pays: change its plan under Manage billing");
        for (const id of await stripe.openCheckouts(customer)) await stripe.expireCheckout(id);
        const session = await stripe.createCheckout({ customer, price, workspaceId, successUrl: `${deps.publicUrl}/plan?checkout=done`, cancelUrl: `${deps.publicUrl}/plan` });
        return session.url;
      });
    },
    async openPortal(workspaceId) {
      const customer = await customerOf(pool, workspaceId);
      if (customer === null) throw new BillingError(409, "this workspace has nothing to manage in Stripe yet");
      const configuration = await stripe.portalConfiguration();
      if (configuration === null) throw new BillingError(503, "billing isn't set up yet: run admin stripe-setup");
      return stripe.createPortal(customer, `${deps.publicUrl}/plan`, configuration);
    },
    syncCustomer(customerId, by = "stripe") {
      return coalesced(customerId, by);
    },
    billRenewal(invoiceId) {
      return ai.renewal(invoiceId);
    },
    async endWorkspace(workspaceId) {
      const customer = await customerOf(pool, workspaceId);
      if (customer === null) return;
      const result = await coalesced(customer, "deletion");
      await ai.nightly(customer, isLive(result.status));
    },
    async checkAll() {
      const { rows } = await pool.query<{ customer_id: string }>("SELECT customer_id FROM app.billing_customer ORDER BY workspace_id");
      let changed = 0;
      let failed = 0;
      for (const { customer_id } of rows) {
        try {
          const result = await coalesced(customer_id, "check");
          if (result.changed) changed++;
          if (result.workspaceId !== null) await ai.nightly(customer_id, isLive(result.status));
        } catch (error) {
          failed++;
          log(`server: billing: the nightly check of ${customer_id} failed`, error);
        }
      }
      // A deleted workspace's customer is gone from billing_customer, but what was put on its invoices is finished.
      for (const customer of await ai.orphans()) {
        try {
          await ai.nightly(customer, false);
        } catch (error) {
          failed++;
          log(`server: billing: finishing managed AI's invoice lines of ${customer} failed`, error);
        }
      }
      return { checked: rows.length, changed, failed };
    },
  };
}

/** Events handled and done for 30 days are forgotten: Stripe stops retrying after three. */
export async function pruneStripeEvents(pool: pg.Pool, now: Date = new Date()): Promise<number> {
  const { rowCount } = await pool.query("DELETE FROM app.stripe_event WHERE done_at < $1::timestamptz - interval '30 days'", [now]);
  return rowCount ?? 0;
}

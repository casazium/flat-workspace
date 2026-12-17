import Stripe from "stripe";
import type { StripeConfig } from "../config.ts";
import { PRODUCT_ID } from "../product.ts";

/**
 * The few Stripe calls the server makes (M7 PR 2; decision 0089), behind one small interface so tests can run the
 * real SDK against the in-memory stand-in (stand-in.ts) and nothing else in the server knows Stripe's shapes.
 *
 * The SDK is pinned to the API version it was released with; a new major is an API upgrade with its own decision.
 */
export const API_VERSION = "2026-11-18.endive";

/** A subscription as the server reads it: only what decides a workspace's plan. Times are seconds, as Stripe's. */
export type Subscription = {
  readonly id: string;
  readonly customer: string;
  readonly status: string;
  readonly created: number;
  /** The lookup key of the subscription's one price; null when it has none or several. */
  readonly lookupKey: string | null;
  /**
   * The plan its one price is for, from the price's metadata, which `admin stripe-setup` sets and which stays when a
   * newer price takes the lookup key over; null when it has none or several.
   */
  readonly plan: string | null;
  /** When the period paid for ends: the item's, since a subscription no longer has its own. */
  readonly periodEnd: number | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly latestInvoice: string | null;
  /** The card Checkout saved on it: an invoice of ours charges it, since the customer has no default of its own. */
  readonly paymentMethod: string | null;
};

export type CheckoutRequest = {
  readonly customer: string;
  readonly price: string;
  readonly workspaceId: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
};

/** An invoice as the server reads it (M7 PR 3): enough to know whether lines can still go on it, and whose it is. */
export type Invoice = {
  readonly id: string;
  readonly customer: string;
  /** draft, open, paid, void or uncollectible. Lines go only on a draft. */
  readonly status: string;
  /** Why Stripe made it: `subscription_cycle` for a renewal; null for one of ours made by hand. */
  readonly billingReason: string | null;
  readonly currency: string;
  readonly metadata: Record<string, string>;
};

/** A line we put on an invoice: an invoice item, in cents, never discounted. */
export type InvoiceLine = {
  readonly customer: string;
  readonly invoice: string;
  readonly cents: number;
  readonly currency: string;
  readonly description: string;
  /** The calendar month it is for, in seconds. */
  readonly period: { readonly start: number; readonly end: number };
  readonly metadata: Record<string, string>;
  readonly idempotencyKey: string;
};

/** What charging a final invoice came to. */
export type Charged = "paid" | "open" | "declined";

export type ProductSetup = { readonly lookupKey: string; readonly name: string; readonly monthlyCents: number; readonly plan: string };

export interface StripeApi {
  /** A new customer for a workspace. `idempotencyKey` makes a retried call return the same one. */
  createCustomer(workspaceId: string, name: string, idempotencyKey: string): Promise<string>;
  /** The customer's Checkout sessions still open. */
  openCheckouts(customer: string): Promise<string[]>;
  expireCheckout(id: string): Promise<void>;
  createCheckout(request: CheckoutRequest): Promise<{ id: string; url: string }>;
  /** Prices by lookup key, active ones only. */
  prices(lookupKeys: readonly string[]): Promise<Map<string, string>>;
  /** Our portal configuration (metadata `flat_workspace`), or null when `admin stripe-setup` hasn't made it. */
  portalConfiguration(): Promise<string | null>;
  createPortal(customer: string, returnUrl: string, configuration: string): Promise<string>;
  /** The customer's subscriptions in any status, newest first. */
  subscriptions(customer: string): Promise<Subscription[]>;
  /** Ends a subscription now; `prorate` credits the unused time to the customer's balance. `comment` says why, in Stripe. */
  cancelSubscription(id: string, prorate: boolean, comment?: string): Promise<void>;
  /**
   * Refunds what was paid on an invoice, in full; returns how many payments were refunded now. Safe to run again: a
   * payment already refunded is skipped, and each refund has its own idempotency key.
   */
  refundInvoice(invoice: string): Promise<number>;
  /** Checks an event's signature and age, and reads it. Throws when either is wrong. */
  event(body: Buffer, signature: string): Stripe.Event;
  /** An invoice, read now; null when there is none. */
  invoice(id: string): Promise<Invoice | null>;
  /** The items on an invoice, with their metadata. */
  invoiceItems(invoice: string): Promise<{ id: string; metadata: Record<string, string> }[]>;
  /** Adds a line to a draft invoice; returns the item's id. */
  addInvoiceItem(line: InvoiceLine): Promise<string>;
  /** The customer's draft invoices, newest first. */
  draftInvoices(customer: string): Promise<Invoice[]>;
  /**
   * A new draft invoice of our own for the customer, taking none of its pending items and not finalized by Stripe on
   * its own, for lines we then add.
   */
  createInvoice(customer: string, metadata: Record<string, string>, description: string, paymentMethod: string | null, idempotencyKey: string): Promise<Invoice>;
  /**
   * Finalizes a draft of ours and charges it. Already finalized or paid counts as done; a card declined, or none to
   * charge, is `declined`.
   */
  finalizeAndCharge(invoice: string): Promise<Charged>;
  /** Makes or finds a product and its monthly price; returns the price. For `admin stripe-setup`. */
  ensurePrice(setup: ProductSetup): Promise<{ price: string; made: boolean }>;
  /** Makes or finds our portal configuration from the prices it lets customers switch between. */
  ensurePortal(prices: readonly string[], returnUrl: string): Promise<{ configuration: string; made: boolean }>;
}

/** Metadata our portal configuration carries, so the server finds it again without another setting. */
export const PORTAL_MARK = { flat_workspace: "v1" } as const;

/** What one Stripe object's id looks like. */
const ID = /^[A-Za-z0-9_]{3,255}$/;
export function readInvoice(i: Stripe.Invoice): Invoice {
  return {
    id: i.id ?? "",
    customer: idOf(i.customer) ?? "",
    status: i.status ?? "draft",
    billingReason: i.billing_reason ?? null,
    currency: i.currency,
    metadata: (i.metadata ?? {}) as Record<string, string>,
  };
}

const idOf = (value: string | { id: string } | null | undefined): string | null => (value === null || value === undefined ? null : typeof value === "string" ? value : value.id);

export function readSubscription(s: Stripe.Subscription): Subscription {
  const items = s.items.data;
  const one = items.length === 1 ? items[0]! : null;
  return {
    id: s.id,
    customer: idOf(s.customer)!,
    status: s.status,
    created: s.created,
    lookupKey: one?.price.lookup_key ?? null,
    plan: one?.price.metadata?.["plan"] ?? null,
    periodEnd: items.length === 0 ? null : Math.max(...items.map((i) => i.current_period_end)),
    cancelAtPeriodEnd: s.cancel_at_period_end || s.cancel_at !== null,
    latestInvoice: idOf(s.latest_invoice),
    paymentMethod: idOf(s.default_payment_method),
  };
}

export function stripeApi(config: StripeConfig): StripeApi {
  const url = new URL(config.url);
  const stripe = new Stripe(config.secretKey, {
    apiVersion: API_VERSION,
    maxNetworkRetries: 2,
    // A webhook waits on these calls, and Stripe gives up on it after 20 seconds.
    timeout: 10_000,
    host: url.hostname,
    port: url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port),
    protocol: url.protocol === "https:" ? "https" : "http",
    telemetry: false,
    appInfo: { name: PRODUCT_ID },
  });
  return {
    async createCustomer(workspaceId, name, idempotencyKey) {
      const c = await stripe.customers.create({ name, metadata: { workspace_id: workspaceId } }, { idempotencyKey });
      return c.id;
    },
    async openCheckouts(customer) {
      const ids: string[] = [];
      for await (const s of stripe.checkout.sessions.list({ customer, status: "open", limit: 100 })) ids.push(s.id);
      return ids;
    },
    async expireCheckout(id) {
      try {
        await stripe.checkout.sessions.expire(id);
      } catch (error) {
        // Completed or expired since it was listed: either way it's no longer open.
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError)) throw error;
      }
    },
    async createCheckout({ customer, price, workspaceId, successUrl, cancelUrl }) {
      const s = await stripe.checkout.sessions.create({
        mode: "subscription",
        customer,
        client_reference_id: workspaceId,
        line_items: [{ price, quantity: 1 }],
        subscription_data: { metadata: { workspace_id: workspaceId }, billing_mode: { type: "flexible" } },
        // Addresses from the start, so Stripe Tax can be switched on later (question 9).
        billing_address_collection: "required",
        customer_update: { address: "auto", name: "auto" },
        success_url: successUrl,
        cancel_url: cancelUrl,
      });
      if (s.url === null) throw new Error("Stripe made a Checkout session without a page");
      return { id: s.id, url: s.url };
    },
    async prices(lookupKeys) {
      const found = new Map<string, string>();
      const list = await stripe.prices.list({ lookup_keys: [...lookupKeys], active: true, limit: 100 });
      for (const p of list.data) if (p.lookup_key !== null) found.set(p.lookup_key, p.id);
      return found;
    },
    async portalConfiguration() {
      for await (const c of stripe.billingPortal.configurations.list({ active: true, limit: 100 })) {
        if (c.metadata?.["flat_workspace"] === PORTAL_MARK.flat_workspace) return c.id;
      }
      return null;
    },
    async createPortal(customer, returnUrl, configuration) {
      const s = await stripe.billingPortal.sessions.create({ customer, return_url: returnUrl, configuration });
      return s.url;
    },
    async subscriptions(customer) {
      const subs: Subscription[] = [];
      for await (const s of stripe.subscriptions.list({ customer, status: "all", limit: 100 })) subs.push(readSubscription(s));
      return subs.sort((a, b) => b.created - a.created || (a.id < b.id ? 1 : -1));
    },
    async cancelSubscription(id, prorate, comment = "a second subscription for one workspace") {
      try {
        await stripe.subscriptions.cancel(id, { prorate, invoice_now: false, cancellation_details: { comment } });
      } catch (error) {
        // Already cancelled: done.
        if (!(error instanceof Stripe.errors.StripeInvalidRequestError && /cancel/i.test(error.message))) throw error;
      }
    },
    async invoice(id) {
      try {
        return readInvoice(await stripe.invoices.retrieve(id));
      } catch (error) {
        if (error instanceof Stripe.errors.StripeInvalidRequestError && error.statusCode === 404) return null;
        throw error;
      }
    },
    async invoiceItems(invoice) {
      const items: { id: string; metadata: Record<string, string> }[] = [];
      for await (const i of stripe.invoiceItems.list({ invoice, limit: 100 })) items.push({ id: i.id, metadata: (i.metadata ?? {}) as Record<string, string> });
      return items;
    },
    async addInvoiceItem(line) {
      const item = await stripe.invoiceItems.create(
        {
          customer: line.customer,
          invoice: line.invoice,
          amount: line.cents,
          currency: line.currency,
          description: line.description,
          period: line.period,
          metadata: line.metadata,
          // At cost plus 10%: a coupon on the plan must not take it below cost.
          discountable: false,
        },
        { idempotencyKey: line.idempotencyKey },
      );
      return item.id;
    },
    async draftInvoices(customer) {
      const found: Invoice[] = [];
      for await (const i of stripe.invoices.list({ customer, status: "draft", limit: 100 })) found.push(readInvoice(i));
      return found;
    },
    async createInvoice(customer, metadata, description, paymentMethod, idempotencyKey) {
      const i = await stripe.invoices.create(
        {
          customer,
          collection_method: "charge_automatically",
          auto_advance: false,
          pending_invoice_items_behavior: "exclude",
          metadata,
          description,
          // Checkout saves the card on the subscription, not the customer: without it this invoice has nothing to charge.
          ...(paymentMethod === null ? {} : { default_payment_method: paymentMethod }),
        },
        { idempotencyKey },
      );
      return readInvoice(i);
    },
    async finalizeAndCharge(invoice) {
      let current = await stripe.invoices.retrieve(invoice);
      if (current.status === "draft") current = await stripe.invoices.finalizeInvoice(invoice, { auto_advance: true });
      if (current.status === "paid") return "paid";
      if (current.status !== "open") return "open";
      try {
        const paid = await stripe.invoices.pay(invoice);
        return paid.status === "paid" ? "paid" : "open";
      } catch (error) {
        // Declined: Stripe's reminders and retries take it from here, as for any invoice.
        if (error instanceof Stripe.errors.StripeCardError) return "declined";
        if (error instanceof Stripe.errors.StripeInvalidRequestError && /already paid/i.test(error.message)) return "paid";
        // No card to charge, or one that can't be: as declined, the operator is told and Stripe's reminders go on.
        if (error instanceof Stripe.errors.StripeInvalidRequestError && /payment method|payment source/i.test(error.message)) return "declined";
        throw error;
      }
    },
    async refundInvoice(invoice) {
      let refunded = 0;
      for await (const p of stripe.invoicePayments.list({ invoice, limit: 100 })) {
        if (p.status !== "paid") continue;
        const intent = idOf(p.payment.payment_intent);
        const charge = idOf(p.payment.charge);
        if (intent === null && charge === null) continue;
        // What was refunded already, by us on an earlier run or by hand in the dashboard: only the rest is refunded now.
        let done = 0;
        for await (const r of stripe.refunds.list(intent !== null ? { payment_intent: intent, limit: 100 } : { charge: charge!, limit: 100 })) {
          if (r.status !== "failed" && r.status !== "canceled") done += r.amount;
        }
        const paid = p.amount_paid ?? p.amount_requested;
        if (done >= paid) continue;
        await stripe.refunds.create(intent !== null ? { payment_intent: intent, amount: paid - done } : { charge: charge!, amount: paid - done }, { idempotencyKey: `refund:${p.id}:${paid - done}` });
        refunded++;
      }
      return refunded;
    },
    event(body, signature) {
      // The default tolerance, 300 seconds: never 0, which would turn the age check off.
      const event = stripe.webhooks.constructEvent(body, signature, config.webhookSecret);
      // A test event never moves a live workspace's plan, nor a live one a test install's.
      if (event.livemode !== config.secretKey.includes("_live_")) throw new Error(`a ${event.livemode ? "live" : "test"} event for a ${event.livemode ? "test" : "live"} key`);
      return event;
    },
    async ensurePrice({ lookupKey, name, monthlyCents, plan }) {
      const existing = await stripe.prices.list({ lookup_keys: [lookupKey], limit: 1, expand: ["data.product"] });
      const found = existing.data[0];
      if (found !== undefined && found.active && found.unit_amount === monthlyCents && found.recurring?.interval === "month") return { price: found.id, made: false };
      // One product per plan: a portal configuration can't offer two prices of one product with the same interval.
      const product = found !== undefined && typeof found.product !== "string" && !("deleted" in found.product && found.product.deleted) ? found.product.id : (await stripe.products.create({ name, metadata: { plan } })).id;
      // A price can't change its amount: a new one takes the lookup key from the old, which keeps working for those on it.
      const price = await stripe.prices.create({ product, currency: "usd", unit_amount: monthlyCents, recurring: { interval: "month" }, lookup_key: lookupKey, transfer_lookup_key: true, metadata: { plan } });
      return { price: price.id, made: true };
    },
    async ensurePortal(prices, returnUrl) {
      const products = new Map<string, string[]>();
      for (const id of prices) {
        const p = await stripe.prices.retrieve(id);
        const product = idOf(p.product as string | { id: string })!;
        products.set(product, [...(products.get(product) ?? []), id]);
      }
      const features: Stripe.BillingPortal.ConfigurationCreateParams.Features = {
        customer_update: { enabled: true, allowed_updates: ["address", "email", "name", "tax_id"] },
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true },
        subscription_cancel: { enabled: true, mode: "at_period_end", proration_behavior: "none" },
        subscription_pause: { enabled: false },
        subscription_update: {
          enabled: true,
          default_allowed_updates: ["price"],
          products: [...products].map(([product, ps]) => ({ product, prices: ps })),
          // Upgrades charge the difference now; downgrades wait for the period's end.
          proration_behavior: "always_invoice",
          schedule_at_period_end: { conditions: [{ type: "decreasing_item_amount" }] },
        },
      };
      const current = await this.portalConfiguration();
      if (current !== null) {
        await stripe.billingPortal.configurations.update(current, { features, default_return_url: returnUrl });
        return { configuration: current, made: false };
      }
      const made = await stripe.billingPortal.configurations.create({ features, default_return_url: returnUrl, metadata: { ...PORTAL_MARK }, name: PRODUCT_ID });
      return { configuration: made.id, made: true };
    },
  };
}

export const isStripeId = (value: unknown): value is string => typeof value === "string" && ID.test(value);

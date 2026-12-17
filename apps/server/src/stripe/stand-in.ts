import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in for Stripe (M7 PR 2; decision 0089), for the server's tests and the end-to-end tests: the API calls
 * stripe/api.ts makes, answered as Stripe's API reference says, kept in memory; a "Checkout" page whose Pay link makes
 * the subscription and sends the signed events Stripe would, and a portal page that cancels or switches it. Events are
 * signed with the endpoint's secret the way Stripe signs them, so the server checks them exactly as it checks Stripe's.
 *
 * Never used in production: the server refuses STRIPE_URL there (config.ts).
 */
export type StandInSubscription = {
  id: string;
  customer: string;
  status: string;
  created: number;
  lookupKey: string;
  price: string;
  periodEnd: number;
  cancelAtPeriodEnd: boolean;
  latestInvoice: string | null;
  /** The card Checkout saved on the subscription. */
  paymentMethod: string | null;
};
type Session = { id: string; customer: string; price: string; status: "open" | "complete" | "expired"; successUrl: string; cancelUrl: string; workspaceId: string; created: number };
type Price = { id: string; product: string; lookupKey: string | null; unitAmount: number; active: boolean; metadata: Record<string, string> };
type Payment = { id: string; invoice: string; intent: string; status: "paid" | "open"; refunded: boolean; amount: number; refundedAmount: number };
export type StandInInvoice = {
  id: string;
  customer: string;
  subscription: string | null;
  status: "draft" | "open" | "paid" | "void" | "uncollectible";
  billingReason: string;
  created: number;
  metadata: Record<string, string>;
  /** A charge for it fails: it stays open, as Stripe's would while it retries. */
  declines?: boolean;
  /** The card it charges; one of a subscription's charges the subscription's card. Stripe customers here have no default. */
  paymentMethod?: string | null;
};
export type StandInItem = { id: string; customer: string; invoice: string | null; amount: number; currency: string; description: string; metadata: Record<string, string>; period: { start: number; end: number } | null; discountable: boolean };
export type SentEvent = { id: string; type: string; object: Record<string, unknown>; status: number | null };

export type StandIn = {
  readonly url: string;
  readonly server: Server;
  customers: Map<string, { id: string; name: string; workspaceId: string }>;
  subscriptions: Map<string, StandInSubscription>;
  sessions: Map<string, Session>;
  prices: Map<string, Price>;
  payments: Payment[];
  portalConfigurations: Map<string, { id: string; name: string | null; metadata: Record<string, string>; features: unknown }>;
  /** Products made, by id: what customers see as the plan's name. */
  products: Map<string, { id: string; name: string; metadata: Record<string, string> }>;
  invoices: Map<string, StandInInvoice>;
  /** Customers whose cards are declined when an invoice is paid. */
  declining: Set<string>;
  items: Map<string, StandInItem>;
  /** Events sent to the server, with the status it answered (null: it couldn't be reached). */
  events: SentEvent[];
  /** Every API call, as `METHOD /path`. */
  calls: string[];
  /** The next call to `METHOD /path` (a prefix) answers `status` with a Stripe error. */
  failNext(call: string, status?: number): void;
  /** Runs `then` just before the next call to `METHOD /path` (a prefix) is answered: something Stripe did meanwhile. */
  beforeNext(call: string, then: () => void): void;
  /** A subscription made as Checkout would make one, without the page. Sends no events unless `send`. */
  subscribe(customer: string, lookupKey: string, options?: { status?: string; created?: number; send?: boolean; price?: string }): Promise<StandInSubscription>;
  /** Changes a subscription as Stripe would, and sends `customer.subscription.updated` (or `.deleted` when it ends). */
  update(id: string, change: Partial<Pick<StandInSubscription, "status" | "lookupKey" | "cancelAtPeriodEnd" | "periodEnd">>, send?: boolean): Promise<void>;
  /**
   * A renewal: a draft `subscription_cycle` invoice for the subscription, and `invoice.created` sent for it, as Stripe
   * does about an hour before it finalizes one. Returns the invoice.
   */
  renew(subscription: string, options?: { send?: boolean; billingReason?: string }): Promise<StandInInvoice>;
  /** Finalizes an invoice as Stripe would after its hour: it takes no more items. */
  finalize(invoice: string): void;
  /** The items on an invoice (null: those still pending for the next one). */
  itemsOf(invoice: string | null, customer?: string): StandInItem[];
  /** Forgets every idempotency key, as Stripe does after about a day. */
  forgetKeys(): void;
  /** Sends a signed event for `object`, as Stripe would; returns the server's status. */
  send(type: string, object: Record<string, unknown>): Promise<number | null>;
  close(): Promise<void>;
};

/** Stripe's signature header for `payload` at `at` (seconds), as its docs describe: HMAC-SHA256 of `t.payload`. */
export function signature(payload: string, secret: string, at = Math.floor(Date.now() / 1000)): string {
  return `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${payload}`).digest("hex")}`;
}

/** Reads a form body the way Stripe's SDK writes one: `a[b][0][c]=x`. */
export function parseForm(body: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(body)) {
    const path = key.replace(/\]/g, "").split("[");
    let node: Record<string, unknown> = root;
    path.forEach((part, i) => {
      if (i === path.length - 1) node[part] = value;
      else node = (node[part] ??= {}) as Record<string, unknown>;
    });
  }
  return root;
}

const list = (url: string, data: unknown[]) => ({ object: "list", data, has_more: false, url });
const escaped = (text: string) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

export async function startStripe({ port = 0, webhookUrl, webhookSecret }: { port?: number; webhookUrl: string; webhookSecret: string }): Promise<StandIn> {
  let n = 0;
  const next = (prefix: string) => `${prefix}_standin${String(++n).padStart(6, "0")}`;
  const now = () => Math.floor(Date.now() / 1000);
  const failures: { call: string; status: number }[] = [];
  const meanwhile: { call: string; then: () => void }[] = [];
  const idempotent = new Map<string, unknown>();

  const subJson = (s: StandInSubscription) => ({
    id: s.id,
    object: "subscription",
    customer: s.customer,
    status: s.status,
    created: s.created,
    cancel_at_period_end: s.cancelAtPeriodEnd,
    cancel_at: null,
    latest_invoice: s.latestInvoice,
    default_payment_method: s.paymentMethod,
    metadata: {},
    items: { object: "list", has_more: false, data: [{ id: `si_${s.id}`, object: "subscription_item", current_period_end: s.periodEnd, price: { id: s.price, object: "price", lookup_key: state.prices.get(s.price)?.lookupKey ?? s.lookupKey, metadata: state.prices.get(s.price)?.metadata ?? {} } }] },
  });

  const state: StandIn = {
    url: "",
    server: undefined as unknown as Server,
    customers: new Map(),
    subscriptions: new Map(),
    sessions: new Map(),
    prices: new Map(),
    payments: [],
    portalConfigurations: new Map(),
    products: new Map(),
    invoices: new Map(),
    declining: new Set(),
    items: new Map(),
    events: [],
    calls: [],
    failNext(call, status = 500) {
      failures.push({ call, status });
    },
    beforeNext(call, then) {
      meanwhile.push({ call, then });
    },
    async subscribe(customer, lookupKey, { status = "active", created = now(), send = false, price: priceId } = {}) {
      const price = priceId !== undefined ? state.prices.get(priceId) : [...state.prices.values()].find((p) => p.lookupKey === lookupKey && p.active);
      const invoice = next("in");
      const s: StandInSubscription = { id: next("sub"), customer, status, created, lookupKey, price: price?.id ?? next("price"), periodEnd: created + 30 * 86400, cancelAtPeriodEnd: false, latestInvoice: invoice, paymentMethod: next("pm") };
      state.subscriptions.set(s.id, s);
      state.payments.push({ id: next("inpay"), invoice, intent: next("pi"), status: status === "active" ? "paid" : "open", refunded: false, amount: price?.unitAmount ?? 0, refundedAmount: 0 });
      if (send) await state.send("customer.subscription.created", subJson(s));
      return s;
    },
    async update(id, change, send = true) {
      const s = state.subscriptions.get(id);
      if (s === undefined) throw new Error(`stand-in: no subscription ${id}`);
      Object.assign(s, change);
      if (change.lookupKey !== undefined) s.price = [...state.prices.values()].find((p) => p.lookupKey === change.lookupKey)?.id ?? s.price;
      if (send) await state.send(s.status === "canceled" ? "customer.subscription.deleted" : "customer.subscription.updated", subJson(s));
    },
    async renew(subscription, { send = true, billingReason = "subscription_cycle" } = {}) {
      const sub = state.subscriptions.get(subscription);
      if (sub === undefined) throw new Error(`stand-in: no subscription ${subscription}`);
      const invoice: StandInInvoice = { id: next("in"), customer: sub.customer, subscription, status: "draft", billingReason, created: now(), metadata: {} };
      state.invoices.set(invoice.id, invoice);
      if (send) await state.send("invoice.created", invoiceJson(invoice));
      return invoice;
    },
    finalize(id) {
      const invoice = state.invoices.get(id);
      if (invoice === undefined) throw new Error(`stand-in: no invoice ${id}`);
      invoice.status = "open";
    },
    itemsOf(invoice, customer) {
      return [...state.items.values()].filter((i) => i.invoice === invoice && (customer === undefined || i.customer === customer));
    },
    forgetKeys() {
      idempotent.clear();
    },
    async send(type, object) {
      const id = next("evt");
      const payload = JSON.stringify({ id, object: "event", type, api_version: "2026-11-18.endive", created: now(), livemode: false, pending_webhooks: 1, data: { object } });
      const sent: SentEvent = { id, type, object, status: null };
      state.events.push(sent);
      try {
        const answer = await fetch(webhookUrl, { method: "POST", headers: { "content-type": "application/json; charset=utf-8", "stripe-signature": signature(payload, webhookSecret) }, body: payload });
        sent.status = answer.status;
      } catch {
        sent.status = null;
      }
      return sent.status;
    },
    async close() {
      await new Promise<void>((resolve) => state.server.close(() => resolve()));
    },
  };

  const api = async (method: string, path: string, query: URLSearchParams, form: Record<string, unknown>, url: string): Promise<[number, unknown]> => {
    const parts = path.split("/").filter(Boolean);
    const notFound: [number, unknown] = [404, { error: { type: "invalid_request_error", message: `No such resource: ${path}` } }];
    const invalid = (message: string): [number, unknown] => [400, { error: { type: "invalid_request_error", message } }];
    if (parts[1] === "invoices" && parts[2] !== undefined) {
      const invoice = state.invoices.get(parts[2]);
      if (invoice === undefined) return notFound;
      if (method === "GET" && parts.length === 3) return [200, invoiceJson(invoice)];
      if (method === "POST" && parts[3] === "finalize") {
        if (invoice.status !== "draft") return invalid("This invoice is already finalized.");
        invoice.status = "open";
        return [200, invoiceJson(invoice)];
      }
      if (method === "POST" && parts[3] === "pay") {
        if (invoice.status !== "open") return invalid(`You can only pay an open invoice; this one is ${invoice.status}.`);
        const card = invoice.paymentMethod ?? (invoice.subscription === null ? null : (state.subscriptions.get(invoice.subscription)?.paymentMethod ?? null));
        if (card === null) return invalid("The customer has no default payment method, and this invoice has none to charge.");
        if (invoice.declines === true || state.declining.has(invoice.customer)) return [402, { error: { type: "card_error", code: "card_declined", message: "Your card was declined." } }];
        invoice.status = "paid";
        return [200, invoiceJson(invoice)];
      }
    }
    if (method === "GET" && path === "/v1/invoices") {
      const found = [...state.invoices.values()].filter((i) => i.customer === query.get("customer") && (query.get("status") === null || i.status === query.get("status")));
      return [200, list(path, found.reverse().map(invoiceJson))];
    }
    if (method === "POST" && path === "/v1/invoices") {
      const customer = String(form["customer"] ?? "");
      if (!state.customers.has(customer)) return invalid(`No such customer: '${customer}'`);
      const invoice: StandInInvoice = { id: next("in"), customer, subscription: null, status: "draft", billingReason: "manual", created: now(), metadata: (form["metadata"] as Record<string, string> | undefined) ?? {}, paymentMethod: form["default_payment_method"] === undefined ? null : String(form["default_payment_method"]) };
      state.invoices.set(invoice.id, invoice);
      if (form["pending_invoice_items_behavior"] === "include") for (const item of state.itemsOf(null, customer)) item.invoice = invoice.id;
      return [200, invoiceJson(invoice)];
    }
    if (method === "POST" && path === "/v1/invoiceitems") {
      const customer = String(form["customer"] ?? "");
      if (!state.customers.has(customer)) return invalid(`No such customer: '${customer}'`);
      const on = form["invoice"] === undefined ? null : String(form["invoice"]);
      if (on !== null) {
        const invoice = state.invoices.get(on);
        if (invoice === undefined) return invalid(`No such invoice: '${on}'`);
        if (invoice.status !== "draft") return invalid("You can only add invoice items to draft invoices.");
      }
      const period = form["period"] as { start?: string; end?: string } | undefined;
      const item: StandInItem = {
        id: next("ii"),
        customer,
        invoice: on,
        amount: Number(form["amount"]),
        currency: String(form["currency"]),
        description: String(form["description"] ?? ""),
        metadata: (form["metadata"] as Record<string, string> | undefined) ?? {},
        period: period?.start === undefined ? null : { start: Number(period.start), end: Number(period.end) },
        discountable: form["discountable"] !== "false",
      };
      state.items.set(item.id, item);
      return [200, itemJson(item)];
    }
    if (method === "GET" && path === "/v1/invoiceitems") {
      const found = [...state.items.values()].filter(
        (i) => (query.get("customer") === null || i.customer === query.get("customer")) && (query.get("invoice") === null || i.invoice === query.get("invoice")) && (query.get("pending") !== "true" || i.invoice === null),
      );
      return [200, list(path, found.map(itemJson))];
    }
    if (method === "POST" && path === "/v1/customers") {
      const meta = (form["metadata"] ?? {}) as Record<string, string>;
      const c = { id: next("cus"), name: String(form["name"] ?? ""), workspaceId: meta["workspace_id"] ?? "" };
      state.customers.set(c.id, c);
      return [200, { id: c.id, object: "customer", name: c.name, metadata: meta }];
    }
    if (method === "GET" && path === "/v1/checkout/sessions") {
      const found = [...state.sessions.values()].filter((s) => s.customer === query.get("customer") && (query.get("status") === null || s.status === query.get("status")));
      return [200, list(path, found.map((s) => ({ id: s.id, object: "checkout.session", status: s.status, customer: s.customer })))];
    }
    if (method === "POST" && parts[0] === "v1" && parts[1] === "checkout" && parts[2] === "sessions" && parts[4] === "expire") {
      const s = state.sessions.get(parts[3]!);
      if (s === undefined) return notFound;
      if (s.status !== "open") return [400, { error: { type: "invalid_request_error", message: `Only Checkout Sessions with a status in ["open"] can be expired.` } }];
      s.status = "expired";
      return [200, { id: s.id, object: "checkout.session", status: s.status }];
    }
    if (method === "POST" && path === "/v1/checkout/sessions") {
      const items = (form["line_items"] ?? {}) as Record<string, { price: string }>;
      const price = items["0"]?.price ?? "";
      if (form["mode"] !== "subscription" || !state.prices.has(price) || typeof form["customer"] !== "string") return [400, { error: { type: "invalid_request_error", message: "bad Checkout request" } }];
      const s: Session = { id: next("cs"), customer: form["customer"], price, status: "open", successUrl: String(form["success_url"]), cancelUrl: String(form["cancel_url"]), workspaceId: String(form["client_reference_id"] ?? ""), created: now() };
      state.sessions.set(s.id, s);
      return [200, { id: s.id, object: "checkout.session", status: "open", url: `${state.url}/checkout/${s.id}`, customer: s.customer }];
    }
    if (method === "GET" && path === "/v1/prices") {
      const keys = Object.values(parseForm(query.toString())["lookup_keys"] ?? {}) as string[];
      const found = [...state.prices.values()].filter((p) => (keys.length === 0 || (p.lookupKey !== null && keys.includes(p.lookupKey))) && (query.get("active") !== "true" || p.active));
      return [200, list(path, found.map((p) => priceJson(p, [...query].some(([k, v]) => k.startsWith("expand[") && v === "data.product"))))];
    }
    if (method === "GET" && parts[1] === "prices" && parts[2] !== undefined) {
      const p = state.prices.get(parts[2]);
      return p === undefined ? notFound : [200, priceJson(p, false)];
    }
    if (method === "POST" && path === "/v1/products") {
      const product = { id: next("prod"), name: String(form["name"]), metadata: (form["metadata"] ?? {}) as Record<string, string> };
      state.products.set(product.id, product);
      return [200, { ...product, object: "product" }];
    }
    if (method === "POST" && path === "/v1/prices") {
      const lookupKey = typeof form["lookup_key"] === "string" ? form["lookup_key"] : null;
      if (lookupKey !== null && form["transfer_lookup_key"] === "true") for (const p of state.prices.values()) if (p.lookupKey === lookupKey) p.lookupKey = null;
      const p: Price = { id: next("price"), product: String(form["product"]), lookupKey, unitAmount: Number(form["unit_amount"]), active: true, metadata: (form["metadata"] ?? {}) as Record<string, string> };
      state.prices.set(p.id, p);
      return [200, priceJson(p, false)];
    }
    if (method === "GET" && path === "/v1/billing_portal/configurations") return [200, list(path, [...state.portalConfigurations.values()].map((c) => ({ ...c, object: "billing_portal.configuration", active: true })))];
    if (method === "POST" && path === "/v1/billing_portal/configurations") {
      const c = { id: next("bpc"), name: form["name"] === undefined ? null : String(form["name"]), metadata: (form["metadata"] ?? {}) as Record<string, string>, features: form["features"] };
      state.portalConfigurations.set(c.id, c);
      return [200, { ...c, object: "billing_portal.configuration" }];
    }
    if (method === "POST" && parts[1] === "billing_portal" && parts[2] === "configurations" && parts[3] !== undefined) {
      const c = state.portalConfigurations.get(parts[3]);
      if (c === undefined) return notFound;
      c.features = form["features"];
      return [200, { ...c, object: "billing_portal.configuration" }];
    }
    if (method === "POST" && path === "/v1/billing_portal/sessions") {
      if (!state.customers.has(String(form["customer"])) || !state.portalConfigurations.has(String(form["configuration"]))) return [400, { error: { type: "invalid_request_error", message: "bad portal request" } }];
      const back = encodeURIComponent(String(form["return_url"]));
      return [200, { id: next("bps"), object: "billing_portal.session", url: `${state.url}/portal/${String(form["customer"])}?return=${back}` }];
    }
    if (method === "GET" && path === "/v1/subscriptions") {
      const found = [...state.subscriptions.values()].filter((s) => s.customer === query.get("customer") && (query.get("status") === "all" || s.status === (query.get("status") ?? "active")));
      return [200, list(path, found.map(subJson))];
    }
    if (method === "DELETE" && parts[1] === "subscriptions" && parts[2] !== undefined) {
      const s = state.subscriptions.get(parts[2]);
      if (s === undefined) return notFound;
      if (s.status === "canceled") return [400, { error: { type: "invalid_request_error", message: "This subscription is already canceled." } }];
      s.status = "canceled";
      return [200, subJson(s)];
    }
    if (method === "GET" && path === "/v1/invoice_payments") {
      const found = state.payments.filter((p) => p.invoice === query.get("invoice"));
      return [200, list(path, found.map((p) => ({ id: p.id, object: "invoice_payment", invoice: p.invoice, status: p.status, amount_paid: p.status === "paid" ? p.amount : null, amount_requested: p.amount, payment: { type: "payment_intent", payment_intent: p.intent } })))];
    }
    if (method === "GET" && path === "/v1/refunds") {
      const p = state.payments.find((x) => x.intent === query.get("payment_intent"));
      return [200, list(path, p !== undefined && p.refundedAmount > 0 ? [{ id: `re_${p.id}`, object: "refund", payment_intent: p.intent, status: "succeeded", amount: p.refundedAmount }] : [])];
    }
    if (method === "POST" && path === "/v1/refunds") {
      const p = state.payments.find((x) => x.intent === form["payment_intent"]);
      if (p === undefined) return [400, { error: { type: "invalid_request_error", message: "No such payment_intent" } }];
      const amount = form["amount"] === undefined ? p.amount - p.refundedAmount : Number(form["amount"]);
      if (p.refundedAmount + amount > p.amount) return [400, { error: { type: "invalid_request_error", code: "charge_already_refunded", message: "Charge has already been refunded." } }];
      p.refundedAmount += amount;
      p.refunded = p.refundedAmount >= p.amount;
      return [200, { id: next("re"), object: "refund", payment_intent: p.intent, status: "succeeded" }];
    }
    void url;
    return notFound;
  };

  const invoiceJson = (i: StandInInvoice) => ({
    id: i.id,
    object: "invoice",
    customer: i.customer,
    status: i.status,
    billing_reason: i.billingReason,
    currency: "usd",
    created: i.created,
    livemode: false,
    metadata: i.metadata,
    parent: i.subscription === null ? null : { type: "subscription_details", subscription_details: { subscription: i.subscription } },
    total: state.itemsOf(i.id).reduce((n, x) => n + x.amount, 0),
  });
  const itemJson = (i: StandInItem) => ({ id: i.id, object: "invoiceitem", customer: i.customer, invoice: i.invoice, amount: i.amount, currency: i.currency, description: i.description, metadata: i.metadata, period: i.period, discountable: i.discountable });

  const priceJson = (p: Price, expandProduct: boolean) => ({
    id: p.id,
    object: "price",
    active: p.active,
    lookup_key: p.lookupKey,
    unit_amount: p.unitAmount,
    currency: "usd",
    recurring: { interval: "month" },
    metadata: p.metadata,
    product: expandProduct ? { id: p.product, object: "product" } : p.product,
  });

  /** The pages a person sees instead of Stripe's: Checkout and the portal. */
  const page = async (url: URL, response: ServerResponse): Promise<boolean> => {
    const html = (body: string) => response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>Stripe stand-in</title>${body}`);
    const to = (location: string) => response.writeHead(303, { location }).end();
    const [, kind, id, action] = url.pathname.split("/");
    if (kind === "checkout" && id !== undefined) {
      const s = state.sessions.get(id);
      if (s === undefined) return false;
      if (action === undefined) {
        const price = state.prices.get(s.price);
        html(`<h1>Pay for ${escaped(price?.lookupKey ?? "a plan")}</h1><p>${s.status}</p><a href="/checkout/${s.id}/pay">Pay</a> <a href="${escaped(s.cancelUrl)}">Back</a>`);
        return true;
      }
      if (action === "pay" && s.status === "open") {
        s.status = "complete";
        const price = state.prices.get(s.price)!;
        const sub = await state.subscribe(s.customer, price.lookupKey ?? "", { price: price.id });
        await state.send("checkout.session.completed", { id: s.id, object: "checkout.session", customer: s.customer, subscription: sub.id, client_reference_id: s.workspaceId, mode: "subscription", status: "complete" });
        await state.send("customer.subscription.created", subJson(sub));
        await state.send("invoice.paid", { id: sub.latestInvoice, object: "invoice", customer: s.customer, subscription: sub.id, billing_reason: "subscription_create" });
        to(s.successUrl);
        return true;
      }
      return false;
    }
    if (kind === "portal" && id !== undefined) {
      const back = url.searchParams.get("return") ?? "/";
      const live = [...state.subscriptions.values()].find((s) => s.customer === id && ["active", "trialing", "past_due"].includes(s.status));
      if (action === undefined) {
        const switches = [...state.prices.values()].filter((p) => p.active && p.lookupKey !== null && p.lookupKey !== live?.lookupKey);
        html(
          `<h1>Your subscription</h1><p>${escaped(live === undefined ? "none" : `${live.lookupKey}, ${live.status}${live.cancelAtPeriodEnd ? ", cancelling" : ""}`)}</p>` +
            (live === undefined
              ? ""
              : `<a href="/portal/${id}/cancel?return=${encodeURIComponent(back)}">Cancel plan</a> <a href="/portal/${id}/end?return=${encodeURIComponent(back)}">End the period</a> ` +
                switches.map((p) => `<a href="/portal/${id}/switch?to=${encodeURIComponent(p.lookupKey!)}&return=${encodeURIComponent(back)}">Switch to ${escaped(p.lookupKey!)}</a>`).join(" ")) +
            ` <a href="${escaped(back)}">Return</a>`,
        );
        return true;
      }
      if (live === undefined) return false;
      if (action === "cancel") await state.update(live.id, { cancelAtPeriodEnd: true });
      else if (action === "end") await state.update(live.id, { status: "canceled" });
      else if (action === "switch") await state.update(live.id, { lookupKey: url.searchParams.get("to") ?? live.lookupKey });
      else return false;
      to(back);
      return true;
    }
    return false;
  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://stand-in");
    const method = request.method ?? "GET";
    if (!url.pathname.startsWith("/v1/")) {
      if (!(await page(url, response))) response.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const call = `${method} ${url.pathname}`;
    state.calls.push(call);
    const json = (status: number, answer: unknown) => response.writeHead(status, { "content-type": "application/json", "request-id": next("req") }).end(JSON.stringify(answer));
    // Every call must carry the secret key, as Stripe's do.
    if (!/^Bearer (sk|rk)_test_/.test(request.headers.authorization ?? "")) return json(401, { error: { type: "invalid_request_error", message: "Invalid API Key provided" } });
    const before = meanwhile.findIndex((m) => call.startsWith(m.call));
    if (before !== -1) meanwhile.splice(before, 1)[0]!.then();
    const failing = failures.findIndex((f) => call.startsWith(f.call));
    if (failing !== -1) {
      const [f] = failures.splice(failing, 1);
      return json(f!.status, { error: { type: f!.status >= 500 ? "api_error" : "invalid_request_error", message: "the stand-in was asked to fail" } });
    }
    const key = request.headers["idempotency-key"];
    const remembered = typeof key === "string" && method === "POST" ? idempotent.get(`${call} ${key}`) : undefined;
    if (remembered !== undefined) return json(200, remembered);
    const [status, answer] = await api(method, url.pathname, url.searchParams, method === "GET" ? {} : parseForm(body), request.url ?? "");
    if (typeof key === "string" && method === "POST" && status === 200) idempotent.set(`${call} ${key}`, answer);
    json(status, answer);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ error: { type: "api_error", message: String(error) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  (state as { url: string }).url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  (state as { server: Server }).server = server;
  return state;
}

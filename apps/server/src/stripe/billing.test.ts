import { testDatabase } from "@workspace/db/testing";
import Fastify from "fastify";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAdmin } from "../admin/admin.ts";
import { planOf, setPlan } from "../plans/plans.ts";
import { registerPlan } from "../plans/route.ts";
import { stripeApi, type StripeApi } from "./api.ts";
import { BillingError, createBilling, lookupKey, planOfLookupKey, pruneStripeEvents, type Billing } from "./billing.ts";
import { signature, startStripe, type StandIn } from "./stand-in.ts";
import { customerOfEvent, registerStripeWebhook, WEBHOOK_PATH, type WebhookDeps } from "./webhook.ts";

/**
 * Paying through Stripe (M7 PR 2; decision 0089), offline: the real SDK and our wrapper against the stand-in, our
 * webhook route receiving the events the stand-in signs, and Postgres. Covers customer first, one open Checkout, the
 * portal, every status, duplicates, events repeated, failed and out of order, and the nightly check.
 */
const db = await testDatabase();
const pool = db.pool;
const SECRET = "whsec_testsecret0123456789";
const KEY = "sk_test_0123456789abcdef";
const PUBLIC = "https://app.example.test";

const alerts: string[] = [];
const logged: string[] = [];
const app = Fastify();
const hook: { -readonly [K in keyof WebhookDeps]: WebhookDeps[K] } = { pool, stripe: null, billing: null, log: (m) => logged.push(m) };
registerStripeWebhook(app, hook);
await app.listen({ port: 0, host: "127.0.0.1" });
const hookUrl = `http://127.0.0.1:${(app.server.address() as { port: number }).port}${WEBHOOK_PATH}`;
const stand: StandIn = await startStripe({ webhookUrl: hookUrl, webhookSecret: SECRET });
const stripe: StripeApi = stripeApi({ secretKey: KEY, webhookSecret: SECRET, url: stand.url, alertEmail: null });
const billing: Billing = createBilling({ pool, stripe, publicUrl: PUBLIC, freeStorageBytes: 1_000_000, alert: async (subject) => void alerts.push(subject), log: (m) => logged.push(m) });
hook.stripe = stripe;
hook.billing = billing;
const sdk = new Stripe(KEY);

beforeAll(async () => {
  expect(await runAdmin(["stripe-setup"], pool, PUBLIC, () => {}, 1_000_000, { stripe, billing })).toBe(0);
});
afterAll(async () => {
  await stand.close();
  await app.close();
  await db.drop();
});

let n = 0;
async function workspace(): Promise<string> {
  const ws = `w_b${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [ws, `Space ${n}`]);
  const owner = `u_b${n}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [owner]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $1)", [owner]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [ws, owner]);
  return ws;
}
const row = async (ws: string) =>
  (await pool.query("SELECT plan, source, stripe_status, subscription_id, cancel_at_period_end, period_end FROM app.workspace_plan WHERE workspace_id = $1", [ws])).rows[0] as
    | { plan: string; source: string; stripe_status: string | null; subscription_id: string | null; cancel_at_period_end: boolean; period_end: Date | null }
    | undefined;
const customer = async (ws: string) => (await pool.query("SELECT customer_id FROM app.billing_customer WHERE workspace_id = $1", [ws])).rows[0]?.customer_id as string | undefined;
const changes = async (ws: string) => (await pool.query("SELECT plan, source, made_by FROM app.workspace_plan_change WHERE workspace_id = $1 ORDER BY id", [ws])).rows;
/** Opens a Checkout page and presses Pay, as an owner would. */
async function pay(url: string): Promise<Response> {
  const page = await fetch(url);
  expect(page.status).toBe(200);
  return fetch(`${url}/pay`, { redirect: "manual" });
}
/** A signed event for the webhook, made with the SDK's own test signer. */
function signed(type: string, object: Record<string, unknown>, { secret = SECRET, at, livemode = false, id = `evt_t${++n}` }: { secret?: string; at?: number; livemode?: boolean; id?: string } = {}) {
  const payload = JSON.stringify({ id, object: "event", type, livemode, created: 1, data: { object } });
  return { id, payload, header: sdk.webhooks.generateTestHeaderString({ payload, secret, ...(at === undefined ? {} : { timestamp: at }) }) };
}
const post = (payload: string, header?: string, contentType = "application/json") =>
  app.inject({ method: "POST", url: WEBHOOK_PATH, payload, headers: { "content-type": contentType, ...(header === undefined ? {} : { "stripe-signature": header }) } });

describe("positive", () => {
  it("makes the customer first, then a Checkout; paying gives the plan through the webhook", async () => {
    const ws = await workspace();
    const url = await billing.startCheckout(ws, "Space", "starter");
    const cus = await customer(ws);
    expect(cus).toMatch(/^cus_/);
    expect(stand.customers.get(cus!)!.workspaceId).toBe(ws);
    const paid = await pay(url);
    expect(paid.status).toBe(303);
    expect(paid.headers.get("location")).toBe(`${PUBLIC}/plan?checkout=done`);
    expect(stand.events.slice(-3).map((e) => [e.type, e.status])).toEqual([
      ["checkout.session.completed", 200],
      ["customer.subscription.created", 200],
      ["invoice.paid", 200],
    ]);
    expect(await row(ws)).toMatchObject({ plan: "starter", source: "stripe", stripe_status: "active", cancel_at_period_end: false });
    expect((await row(ws))!.period_end).toBeInstanceOf(Date);
    expect(await changes(ws)).toEqual([{ plan: "starter", source: "stripe", made_by: "stripe" }]);
    expect((await planOf(pool, ws)).limits.memberCap).toBe(10);
  });

  it("switches and cancels through the portal, ending on Free with its status and nothing deleted", async () => {
    const ws = await workspace();
    await pay(await billing.startCheckout(ws, "Space", "starter"));
    const portal = await billing.openPortal(ws);
    expect(portal).toContain(`/portal/${await customer(ws)}?return=`);
    const go = (action: string, extra = "") => fetch(`${stand.url}/portal/${portal.split("/portal/")[1]!.split("?")[0]}/${action}?return=x${extra}`, { redirect: "manual" });
    expect((await go("switch", `&to=${lookupKey("team")}`)).status).toBe(303);
    expect(await row(ws)).toMatchObject({ plan: "team", stripe_status: "active" });
    await go("cancel");
    expect(await row(ws)).toMatchObject({ plan: "team", cancel_at_period_end: true });
    await go("end");
    expect(await row(ws)).toMatchObject({ plan: "free", source: "stripe", stripe_status: "canceled" });
    expect((await pool.query("SELECT count(*)::int AS n FROM app.workspace_member WHERE workspace_id = $1", [ws])).rows[0].n).toBe(1);
    expect((await changes(ws)).map((c) => c.plan)).toEqual(["starter", "team", "free"]);
  });

  it("keeps the plan while a payment is past due, telling owners once, and clears that once paid", async () => {
    const ws = await workspace();
    await pay(await billing.startCheckout(ws, "Space", "team"));
    const sub = (await row(ws))!.subscription_id!;
    await stand.update(sub, { status: "past_due" });
    expect(await row(ws)).toMatchObject({ plan: "team", stripe_status: "past_due" });
    const notices = () => pool.query("SELECT excerpt FROM app.notification WHERE workspace_id = $1 AND kind = 'plan'", [ws]).then((r) => r.rows.map((x) => x.excerpt));
    expect(await notices()).toEqual(["past_due:team"]);
    await stand.update(sub, { status: "past_due", periodEnd: 2_000_000_000 });
    expect(await notices()).toEqual(["past_due:team"]);
    await stand.update(sub, { status: "active" });
    expect((await pool.query("SELECT about FROM app.plan_notice WHERE workspace_id = $1", [ws])).rows).toEqual([]);
  });

  it("replaces a comp when the workspace buys, and the nightly check mends a webhook that never came", async () => {
    const ws = await workspace();
    await setPlan(pool, ws, "team");
    const cus = await billing.ensureCustomer(ws, "Space");
    await stand.subscribe(cus, lookupKey("starter"));
    expect((await row(ws))!.source).toBe("comped");
    const run = await billing.checkAll();
    expect(run.failed).toBe(0);
    expect(run.changed).toBeGreaterThanOrEqual(1);
    expect(await row(ws)).toMatchObject({ plan: "starter", source: "stripe", stripe_status: "active" });
    expect((await changes(ws)).at(-1)).toEqual({ plan: "starter", source: "stripe", made_by: "check" });
    expect(logged.some((l) => l.includes(`corrected ${ws}`))).toBe(true);
  });

  it("makes prices and portal settings once, and Business links for the operator", async () => {
    const lines: string[] = [];
    expect(await runAdmin(["stripe-setup"], pool, PUBLIC, (l) => lines.push(l), 1, { stripe, billing })).toBe(0);
    expect(lines.filter((l) => l.includes("already there"))).toHaveLength(3);
    // What customers see on Checkout, invoices and the portal carries the product's name (decision 0091).
    expect([...stand.products.values()].map((p) => p.name)).toEqual(["Decklepad Starter", "Decklepad Team", "Decklepad Business"]);
    expect([...stand.portalConfigurations.values()].map((c) => c.name)).toEqual(["decklepad"]);
    expect(lines.join("\n")).toContain(`${PUBLIC}${WEBHOOK_PATH}`);
    expect(stand.portalConfigurations.size).toBe(1);
    const ws = await workspace();
    const out: string[] = [];
    expect(await runAdmin(["checkout", ws, "business"], pool, PUBLIC, (l) => out.push(l), 1, { stripe, billing })).toBe(0);
    expect(out[1]).toMatch(/\/checkout\/cs_/);
    await pay(out[1]!);
    expect((await row(ws))!.plan).toBe("business");
    const shown: string[] = [];
    await runAdmin(["plan", ws], pool, PUBLIC, (l) => shown.push(l), 1);
    expect(shown).toEqual([`${ws}: Business, through Stripe (active)`]);
  });
});

/** The plan routes as the API serves them, for a person with `role` in `ws`. */
async function routes(ws: string, role: string, withBilling: Billing | null = billing) {
  // As the API server sets up its validator (app.ts): extra properties are refused, not dropped.
  const api = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  registerPlan(api, { pool, freeStorageBytes: 1_000_000, billing: withBilling, session: async () => ({ userId: "u", workspaceId: ws, role }) as never });
  await api.ready();
  return api;
}

describe("positive, routes", () => {
  it("gives an owner a Checkout page and then the portal, and the plan screen what it needs", async () => {
    const ws = await workspace();
    const api = await routes(ws, "owner");
    const res = await api.inject({ method: "POST", url: "/api/plan/checkout", payload: { plan: "team" } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    await pay((res.json() as { url: string }).url);
    const portal = await api.inject({ method: "POST", url: "/api/plan/portal", payload: {} });
    expect(portal.statusCode).toBe(200);
    expect((portal.json() as { url: string }).url).toContain("/portal/");
    const view = (await api.inject({ method: "GET", url: "/api/plan" })).json() as { plan: string; billing: Record<string, unknown> };
    expect(view.plan).toBe("team");
    expect(view.billing).toMatchObject({ enabled: true, canManage: true, status: "active", live: true, hasCustomer: true, cancelAtPeriodEnd: false });
    expect(typeof view.billing["periodEnd"]).toBe("string");
    await api.close();
  });
});

describe("negative, routes", () => {
  it("lets only owners buy, takes only a known plan in a JSON body, and says when billing is off", async () => {
    const ws = await workspace();
    for (const role of ["admin", "member", "guest"]) {
      const api = await routes(ws, role);
      expect((await api.inject({ method: "POST", url: "/api/plan/checkout", payload: { plan: "team" } })).statusCode, role).toBe(403);
      expect((await api.inject({ method: "POST", url: "/api/plan/portal", payload: {} })).statusCode, role).toBe(403);
      await api.close();
    }
    const api = await routes(ws, "owner");
    expect((await api.inject({ method: "POST", url: "/api/plan/checkout", payload: { plan: "gold" } })).statusCode).toBe(400);
    expect((await api.inject({ method: "POST", url: "/api/plan/checkout", payload: { plan: "team", extra: 1 } })).statusCode).toBe(400);
    expect((await api.inject({ method: "POST", url: "/api/plan/checkout", payload: "plan=team", headers: { "content-type": "application/x-www-form-urlencoded" } })).statusCode).toBe(415);
    expect((await api.inject({ method: "POST", url: "/api/plan/checkout", payload: { plan: "business" } })).statusCode).toBe(400);
    expect((await api.inject({ method: "POST", url: "/api/plan/portal", payload: {} })).statusCode).toBe(409);
    await api.close();
    const off = await routes(ws, "owner", null);
    expect((await off.inject({ method: "POST", url: "/api/plan/checkout", payload: { plan: "team" } })).statusCode).toBe(404);
    expect(((await off.inject({ method: "GET", url: "/api/plan" })).json() as { billing: { enabled: boolean } }).billing.enabled).toBe(false);
    await off.close();
  });
});

describe("negative", () => {
  it("refuses a second purchase, Free, Business on the screen and a plan with no price", async () => {
    const ws = await workspace();
    await pay(await billing.startCheckout(ws, "Space", "starter"));
    await expect(billing.startCheckout(ws, "Space", "team")).rejects.toMatchObject({ statusCode: 409 });
    await expect(billing.startCheckout(ws, "Space", "free")).rejects.toMatchObject({ statusCode: 400 });
    await expect(billing.startCheckout(ws, "Space", "business")).rejects.toMatchObject({ statusCode: 400 });
    const bare = createBilling({ pool, stripe: { ...stripe, prices: async () => new Map() }, publicUrl: PUBLIC, freeStorageBytes: 1 });
    await expect(bare.startCheckout(await workspace(), "Space", "team")).rejects.toThrow("run admin stripe-setup");
    await expect(billing.startCheckout("w_none", "Space", "team")).rejects.toMatchObject({ statusCode: 404 });
  });

  it("refuses the portal without a customer or without its settings", async () => {
    await expect(billing.openPortal(await workspace())).rejects.toMatchObject({ statusCode: 409 });
    const ws = await workspace();
    await billing.ensureCustomer(ws, "Space");
    const unset = createBilling({ pool, stripe: { ...stripe, portalConfiguration: async () => null }, publicUrl: PUBLIC, freeStorageBytes: 1 });
    await expect(unset.openPortal(ws)).rejects.toBeInstanceOf(BillingError);
  });

  it("refuses events that aren't Stripe's, before any work", async () => {
    const before = stand.calls.length;
    const good = signed("customer.subscription.updated", { customer: "cus_x" });
    expect((await post(good.payload)).statusCode).toBe(400);
    expect((await post(good.payload, "t=1,v1=abc")).statusCode).toBe(400);
    expect((await post(good.payload, signed("x", {}, { secret: "whsec_another0123456789" }).header)).statusCode).toBe(400);
    expect((await post(good.payload.replace("cus_x", "cus_y"), good.header)).statusCode).toBe(400);
    const old = signed("customer.subscription.updated", { customer: "cus_x" }, { at: Math.floor(Date.now() / 1000) - 301 });
    expect((await post(old.payload, old.header)).statusCode).toBe(400);
    const live = signed("customer.subscription.updated", { customer: "cus_x" }, { livemode: true });
    expect((await post(live.payload, live.header)).statusCode).toBe(400);
    expect((await post("x=1", good.header, "application/x-www-form-urlencoded")).statusCode).toBe(415);
    expect(stand.calls.length).toBe(before);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.stripe_event WHERE id = ANY($1)", [[good.id, old.id, live.id]])).rows[0].n).toBe(0);
  });

  it("answers 404 with billing off, and the admin commands say so", async () => {
    const off = Fastify();
    registerStripeWebhook(off, { pool, stripe: null, billing: null });
    const e = signed("invoice.paid", { customer: "cus_x" });
    expect((await off.inject({ method: "POST", url: WEBHOOK_PATH, payload: e.payload, headers: { "content-type": "application/json", "stripe-signature": e.header } })).statusCode).toBe(404);
    await off.close();
    const out: string[] = [];
    expect(await runAdmin(["stripe-setup"], pool, PUBLIC, (l) => out.push(l), 1)).toBe(1);
    expect(out).toEqual(["billing is off: set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET first"]);
    expect(await runAdmin(["checkout", "w_x", "free"], pool, PUBLIC, () => {}, 1, { stripe, billing })).toBe(2);
    expect(await runAdmin(["checkout", "w_none", "team"], pool, PUBLIC, () => {}, 1, { stripe, billing })).toBe(1);
    const paying = await workspace();
    await pay(await billing.startCheckout(paying, "Space", "team"));
    const said: string[] = [];
    expect(await runAdmin(["checkout", paying, "business"], pool, PUBLIC, (l) => said.push(l), 1, { stripe, billing })).toBe(1);
    expect(said[1]).toContain("lookup key flat_business_monthly");
  });

  it("writes nothing for a customer that is no workspace's, and keeps the plan for a price it doesn't know", async () => {
    const e = signed("customer.subscription.updated", { customer: "cus_nobody" });
    expect((await post(e.payload, e.header)).statusCode).toBe(200);
    expect(logged.some((l) => l.includes("cus_nobody"))).toBe(true);
    const ws = await workspace();
    await pay(await billing.startCheckout(ws, "Space", "team"));
    const sub = (await row(ws))!.subscription_id!;
    // A price made by hand in the dashboard, naming no plan either way.
    stand.prices.set("price_byhand", { id: "price_byhand", product: "prod_x", lookupKey: "someone_elses_price", unitAmount: 100, active: true, metadata: {} });
    stand.subscriptions.get(sub)!.price = "price_byhand";
    const before = alerts.length;
    await stand.update(sub, { status: "past_due" });
    expect(alerts.length).toBe(before + 1);
    expect((await row(ws))!.plan).toBe("team");
    expect(alerts.some((a) => a.includes(sub))).toBe(true);
  });

  it("answers 500 when the work fails, leaving the event to run again, and then does it", async () => {
    const ws = await workspace();
    const cus = await billing.ensureCustomer(ws, "Space");
    await stand.subscribe(cus, lookupKey("starter"));
    const e = signed("customer.subscription.created", { customer: cus });
    stand.failNext("GET /v1/subscriptions", 400);
    expect((await post(e.payload, e.header)).statusCode).toBe(500);
    expect((await pool.query("SELECT done_at FROM app.stripe_event WHERE id = $1", [e.id])).rows[0].done_at).toBeNull();
    expect(await row(ws)).toBeUndefined();
    expect((await post(e.payload, e.header)).statusCode).toBe(200);
    expect((await row(ws))!.plan).toBe("starter");
  });
});

describe("edge cases", () => {
  it("keeps reading those on an old price as its plan after the price changes and a newer one takes the lookup key", async () => {
    const ws = await workspace();
    await pay(await billing.startCheckout(ws, "Space", "starter"));
    const sub = (await row(ws))!.subscription_id!;
    const old = stand.subscriptions.get(sub)!.price;
    const raised = await stripe.ensurePrice({ lookupKey: lookupKey("starter"), name: "Starter", monthlyCents: 4900, plan: "starter" });
    expect(raised.made).toBe(true);
    expect(stand.prices.get(old)!.lookupKey).toBeNull();
    const before = alerts.length;
    await stand.update(sub, { status: "past_due" });
    expect(await row(ws)).toMatchObject({ plan: "starter", stripe_status: "past_due" });
    expect(alerts.length).toBe(before);
  });

  it("refunds only what's left when part was refunded by hand", async () => {
    const ws = await workspace();
    const cus = await billing.ensureCustomer(ws, "Space");
    const t = Math.floor(Date.now() / 1000);
    const first = await stand.subscribe(cus, lookupKey("starter"), { created: t - 60 });
    await stand.subscribe(cus, lookupKey("team"), { created: t });
    const payment = stand.payments.find((p) => p.invoice === first.latestInvoice)!;
    payment.refundedAmount = 1000;
    await billing.syncCustomer(cus);
    expect(payment.refundedAmount).toBe(payment.amount);
    expect(payment.refunded).toBe(true);
  });

  it("credits a run shared by an event and the nightly check to the event", async () => {
    const ws = await workspace();
    const cus = await billing.ensureCustomer(ws, "Space");
    await stand.subscribe(cus, lookupKey("team"));
    const first = billing.syncCustomer(cus, "check");
    const [a, b] = [billing.syncCustomer(cus, "check"), billing.syncCustomer(cus, "stripe")];
    await Promise.all([first, a, b]);
    // All three share the first run, which hadn't started: the event's.
    expect((await changes(ws)).map((c) => c.made_by)).toEqual(["stripe"]);
    await stand.update((await row(ws))!.subscription_id!, { lookupKey: lookupKey("starter") }, false);
    await Promise.all([billing.syncCustomer(cus, "check"), billing.syncCustomer(cus, "check")]);
    expect((await changes(ws)).at(-1)!.made_by).toBe("check");
  });

  it("keeps the webhook's raw body to its own route: the app's other JSON routes still parse JSON", async () => {
    const both = Fastify();
    both.post("/api/other", async (request) => ({ got: request.body }));
    registerStripeWebhook(both, { pool, stripe: null, billing: null });
    const res = await both.inject({ method: "POST", url: "/api/other", payload: { a: 1 } });
    expect(res.json()).toEqual({ got: { a: 1 } });
    expect((await both.inject({ method: "POST", url: WEBHOOK_PATH, payload: { a: 1 } })).statusCode).toBe(404);
    await both.close();
  });

  it("goes on to the next customer when the nightly check fails for one", async () => {
    await workspace().then((ws) => billing.ensureCustomer(ws, "Space"));
    stand.failNext("GET /v1/subscriptions", 401);
    const run = await billing.checkAll();
    expect(run.failed).toBe(1);
    expect(run.checked).toBeGreaterThan(1);
    expect(logged.some((l) => l.includes("the nightly check of cus_"))).toBe(true);
  });

  it("does nothing for a repeat of a done event", async () => {
    const ws = await workspace();
    const cus = await billing.ensureCustomer(ws, "Space");
    const e = signed("invoice.paid", { customer: cus });
    expect((await post(e.payload, e.header)).json()).toEqual({ received: true });
    const before = stand.calls.length;
    expect((await post(e.payload, e.header)).json()).toEqual({ received: true, repeat: true });
    expect(stand.calls.length).toBe(before);
  });

  it("ends in Stripe's current state whatever order events come in", async () => {
    const ws = await workspace();
    await pay(await billing.startCheckout(ws, "Space", "starter"));
    const sub = (await row(ws))!.subscription_id!;
    await stand.update(sub, { status: "canceled" }, false);
    // The created event, late, after the deletion: re-reading shows the subscription ended.
    const late = signed("customer.subscription.created", { customer: stand.subscriptions.get(sub)!.customer });
    await post(late.payload, late.header);
    expect(await row(ws)).toMatchObject({ plan: "free", stripe_status: "canceled" });
  });

  it("gives two owners at once one customer and one open Checkout", async () => {
    const ws = await workspace();
    const [a, b] = await Promise.all([billing.startCheckout(ws, "Space", "starter"), billing.startCheckout(ws, "Space", "team")]);
    expect(a).not.toBe(b);
    const cus = (await customer(ws))!;
    expect([...stand.customers.values()].filter((c) => c.workspaceId === ws)).toHaveLength(1);
    expect([...stand.sessions.values()].filter((s) => s.customer === cus && s.status === "open")).toHaveLength(1);
  });

  it("refunds a second subscription made at the same time, once even when a run fails halfway, and credits an older one", async () => {
    const ws = await workspace();
    const cus = await billing.ensureCustomer(ws, "Space");
    const t = Math.floor(Date.now() / 1000);
    const first = await stand.subscribe(cus, lookupKey("starter"), { created: t - 60 });
    const second = await stand.subscribe(cus, lookupKey("team"), { created: t });
    stand.failNext(`DELETE /v1/subscriptions/${first.id}`, 400);
    await expect(billing.syncCustomer(cus)).rejects.toThrow();
    expect(stand.payments.find((p) => p.invoice === first.latestInvoice)!.refunded).toBe(true);
    const refunds = () => stand.calls.filter((c) => c === "POST /v1/refunds").length;
    const before = refunds();
    await billing.syncCustomer(cus);
    expect(refunds()).toBe(before);
    expect(stand.subscriptions.get(first.id)!.status).toBe("canceled");
    expect(await row(ws)).toMatchObject({ plan: "team", subscription_id: second.id });
    expect(alerts.some((a) => a === `a second subscription for ${ws}`)).toBe(true);

    const ws2 = await workspace();
    const cus2 = await billing.ensureCustomer(ws2, "Space");
    const old = await stand.subscribe(cus2, lookupKey("starter"), { created: t - 40 * 86400 });
    await stand.subscribe(cus2, lookupKey("team"), { created: t });
    await billing.syncCustomer(cus2);
    expect(stand.payments.find((p) => p.invoice === old.latestInvoice)!.refunded).toBe(false);
    expect(stand.subscriptions.get(old.id)!.status).toBe("canceled");
  });

  it("keeps a comp made after a subscription lapsed, through events and the nightly check", async () => {
    const ws = await workspace();
    await pay(await billing.startCheckout(ws, "Space", "starter"));
    const sub = (await row(ws))!.subscription_id!;
    await stand.update(sub, { status: "canceled" });
    await setPlan(pool, ws, "team");
    await billing.checkAll();
    await stand.update(sub, { status: "canceled" });
    expect(await row(ws)).toMatchObject({ plan: "team", source: "comped" });
  });

  it("shows an unpaid first attempt as Free, and lets the owner try again", async () => {
    const ws = await workspace();
    const cus = await billing.ensureCustomer(ws, "Space");
    await stand.subscribe(cus, lookupKey("team"), { status: "incomplete", send: true });
    expect(await row(ws)).toMatchObject({ plan: "free", source: "stripe", stripe_status: "incomplete" });
    expect(await billing.startCheckout(ws, "Space", "team")).toMatch(/\/checkout\//);
  });

  it("shares one run among a burst of events for one customer", async () => {
    const ws = await workspace();
    const cus = await billing.ensureCustomer(ws, "Space");
    await stand.subscribe(cus, lookupKey("starter"));
    const reads = () => stand.calls.filter((c) => c === "GET /v1/subscriptions").length;
    const before = reads();
    const results = await Promise.all(Array.from({ length: 12 }, () => billing.syncCustomer(cus)));
    expect(results.every((r) => r.plan === "starter")).toBe(true);
    expect(reads() - before).toBeLessThanOrEqual(2);
    // And a run after a burst still reads again.
    await billing.syncCustomer(cus);
    expect(reads() - before).toBeLessThanOrEqual(3);
  });

  it("forgets done events after 30 days, never ones still to run", async () => {
    // Now, so other tests' events, done moments ago, are well inside the 30 days.
    const now = new Date();
    await pool.query("INSERT INTO app.stripe_event (id, type, done_at) VALUES ('evt_old', 'x', $1), ('evt_edge', 'x', $2), ('evt_open', 'x', NULL)", [
      new Date(now.getTime() - 30 * 86400_000 - 1),
      new Date(now.getTime() - 30 * 86400_000),
    ]);
    expect(await pruneStripeEvents(pool, now)).toBe(1);
    expect((await pool.query("SELECT id FROM app.stripe_event WHERE id IN ('evt_old', 'evt_edge', 'evt_open') ORDER BY id")).rows.map((r) => r.id)).toEqual(["evt_edge", "evt_open"]);
  });

  it("reads plans from lookup keys and customers from events strictly", () => {
    expect(planOfLookupKey("flat_team_monthly")).toBe("team");
    for (const key of [null, "", "flat_free_monthly", "flat_gold_monthly", "team", "flat_team_monthly_x"]) expect(planOfLookupKey(key), String(key)).toBeNull();
    const event = (type: string, object: Record<string, unknown>) => ({ type, data: { object } }) as unknown as Stripe.Event;
    expect(customerOfEvent(event("checkout.session.completed", { mode: "payment", customer: "cus_1" }))).toBeNull();
    expect(customerOfEvent(event("invoice.paid", { customer: { id: "cus_2" } }))).toBe("cus_2");
    expect(customerOfEvent(event("invoice.paid", { customer: null }))).toBeNull();
    expect(signature("{}", SECRET, 5)).toMatch(/^t=5,v1=[0-9a-f]{64}$/);
  });
});

import type Stripe from "stripe";
import { afterAll, describe, expect, it } from "vitest";
import { isStripeId, readSubscription, stripeApi } from "./api.ts";
import { startStripe } from "./stand-in.ts";

/**
 * The Stripe wrapper (M7 PR 2; decision 0089): how a subscription is read, and the calls whose edges billing.test.ts
 * doesn't reach, against the stand-in with the real SDK.
 */
const stand = await startStripe({ webhookUrl: "http://127.0.0.1:9/none", webhookSecret: "whsec_unused0123456789" });
const api = stripeApi({ secretKey: "sk_test_0123456789abcdef", webhookSecret: "whsec_unused0123456789", url: stand.url, alertEmail: null });
afterAll(() => stand.close());

const sub = (over: Partial<Record<string, unknown>> = {}, items: unknown[] = [{ current_period_end: 200, price: { lookup_key: "flat_team_monthly" } }]) =>
  ({ id: "sub_1", customer: "cus_1", status: "active", created: 1, cancel_at_period_end: false, cancel_at: null, latest_invoice: "in_1", items: { data: items }, ...over }) as unknown as Stripe.Subscription;

describe("positive", () => {
  it("reads a subscription's plan, period and cancelling", () => {
    expect(readSubscription(sub())).toEqual({ id: "sub_1", customer: "cus_1", status: "active", created: 1, lookupKey: "flat_team_monthly", plan: null, periodEnd: 200, cancelAtPeriodEnd: false, latestInvoice: "in_1", paymentMethod: null });
    expect(readSubscription(sub({}, [{ current_period_end: 1, price: { lookup_key: null, metadata: { plan: "team" } } }])).plan).toBe("team");
    expect(readSubscription(sub({ customer: { id: "cus_2" }, latest_invoice: { id: "in_2" }, cancel_at_period_end: true }))).toMatchObject({ customer: "cus_2", latestInvoice: "in_2", cancelAtPeriodEnd: true });
  });

  it("finds an existing price again, and makes a new one, taking over the lookup key, when the amount changed", async () => {
    const first = await api.ensurePrice({ lookupKey: "flat_starter_monthly", name: "Starter", monthlyCents: 3900, plan: "starter" });
    expect(first.made).toBe(true);
    expect(await api.ensurePrice({ lookupKey: "flat_starter_monthly", name: "Starter", monthlyCents: 3900, plan: "starter" })).toEqual({ price: first.price, made: false });
    const raised = await api.ensurePrice({ lookupKey: "flat_starter_monthly", name: "Starter", monthlyCents: 4900, plan: "starter" });
    expect(raised.made).toBe(true);
    expect(stand.prices.get(raised.price)!.product).toBe(stand.prices.get(first.price)!.product);
    expect(stand.prices.get(first.price)!.lookupKey).toBeNull();
    expect((await api.prices(["flat_starter_monthly"])).get("flat_starter_monthly")).toBe(raised.price);
  });
});

describe("negative", () => {
  it("passes on errors it can't treat as done", async () => {
    stand.failNext("POST /v1/checkout/sessions/cs_x/expire", 401);
    await expect(api.expireCheckout("cs_x")).rejects.toThrow();
    stand.failNext("DELETE /v1/subscriptions/sub_x", 401);
    await expect(api.cancelSubscription("sub_x", false)).rejects.toThrow();
    await expect(api.cancelSubscription("sub_missing", false)).rejects.toThrow();
  });

  it("refuses an event whose signature doesn't check", () => {
    expect(() => api.event(Buffer.from("{}"), "t=1,v1=00")).toThrow();
    expect(isStripeId("cus_1")).toBe(true);
    for (const bad of ["", "a", "cus 1", 1, null]) expect(isStripeId(bad), String(bad)).toBe(false);
  });
});

describe("edge cases", () => {
  it("reads no plan from a subscription with no item or several, and counts a set end date as cancelling", () => {
    expect(readSubscription(sub({}, []))).toMatchObject({ lookupKey: null, periodEnd: null });
    const two = readSubscription(sub({}, [{ current_period_end: 100, price: { lookup_key: "a" } }, { current_period_end: 300, price: { lookup_key: "b" } }]));
    expect(two).toMatchObject({ lookupKey: null, periodEnd: 300 });
    expect(readSubscription(sub({ cancel_at: 500 })).cancelAtPeriodEnd).toBe(true);
    expect(readSubscription(sub({ latest_invoice: null })).latestInvoice).toBeNull();
  });

  it("treats a session no longer open, and a subscription already cancelled, as done; refunds nothing unpaid", async () => {
    await expect(api.expireCheckout("cs_never")).resolves.toBeUndefined();
    const cus = await api.createCustomer("w_edge", "Edge", "customer:w_edge");
    expect(await api.createCustomer("w_edge", "Edge", "customer:w_edge")).toBe(cus);
    const s = await stand.subscribe(cus, "flat_starter_monthly", { status: "incomplete" });
    expect(await api.refundInvoice(s.latestInvoice!)).toBe(0);
    await api.cancelSubscription(s.id, false);
    await expect(api.cancelSubscription(s.id, false)).resolves.toBeUndefined();
    expect(await api.openCheckouts(cus)).toEqual([]);
    expect(await api.portalConfiguration()).toBeNull();
  });
});

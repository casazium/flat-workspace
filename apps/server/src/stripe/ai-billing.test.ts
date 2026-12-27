import { testDatabase } from "@workspace/db/testing";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAdmin } from "../admin/admin.ts";
import { monthOf, sweep } from "../ai/meter.ts";
import { planView } from "../plans/route.ts";
import { centsOf, createAiBilling, lineWords, MIN_CHARGE_CENTS, periodOf, type AiBilling } from "./ai-billing.ts";
import { stripeApi, type StripeApi } from "./api.ts";
import { createBilling, lookupKey, type Billing } from "./billing.ts";
import { startStripe, type StandIn } from "./stand-in.ts";
import { registerStripeWebhook, WEBHOOK_PATH, type WebhookDeps } from "./webhook.ts";

/**
 * Managed AI on the invoice (M7 PR 3; decision 0090), offline: the real SDK and our wrapper against the stand-in, the
 * webhook receiving the stand-in's signed `invoice.created`, and Postgres. Most tests drive the billing with a clock of
 * their own; the webhook ones use the real time.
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
const stand: StandIn = await startStripe({ webhookUrl: `http://127.0.0.1:${(app.server.address() as { port: number }).port}${WEBHOOK_PATH}`, webhookSecret: SECRET });
const stripe: StripeApi = stripeApi({ secretKey: KEY, webhookSecret: SECRET, url: stand.url, alertEmail: null });
const alert = async (subject: string) => void alerts.push(subject);
const billing: Billing = createBilling({ pool, stripe, publicUrl: PUBLIC, freeStorageBytes: 1_000_000, alert, log: (m) => logged.push(m) });
hook.stripe = stripe;
hook.billing = billing;

let clock = new Date("2027-01-17T10:00:00Z");
const ai: AiBilling = createAiBilling({ pool, stripe, alert, log: (m) => logged.push(m), now: () => clock });

beforeAll(async () => {
  expect(await runAdmin(["stripe-setup"], pool, PUBLIC, () => {}, 1_000_000, { stripe, billing })).toBe(0);
});
afterAll(async () => {
  await stand.close();
  await app.close();
  await db.drop();
});

let n = 0;
/** A workspace with a Stripe customer and, unless `paying` is false, a live Team subscription. */
async function paying(live = true): Promise<{ ws: string; cus: string; sub: string | null }> {
  const ws = `w_ai${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [ws, `Space ${n}`]);
  const cus = await billing.ensureCustomer(ws, `Space ${n}`);
  const sub = live ? (await stand.subscribe(cus, lookupKey("team"))).id : null;
  return { ws, cus, sub };
}
/** A request, settled at `micros`, as the meter would have written it. */
async function used(ws: string, month: string, micros: number, { payer = "customer", state = "settled", at }: { payer?: string; state?: string; at?: Date } = {}): Promise<string> {
  const started = at ?? new Date(`${month}T12:00:00Z`);
  const { rows } = await pool.query(
    `INSERT INTO app.ai_usage (workspace_id, started_at, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at, payer)
       VALUES ($1, $2, $3, 'inline', $4, 'claude-opus-5-5', $5, $6, $7, $8, $9) RETURNING id::text`,
    [ws, started, month, payer === "none" ? "endpoint" : "managed", state, micros, state === "reserved" ? null : micros, state === "reserved" ? null : started, payer],
  );
  return rows[0].id as string;
}
const ledger = async (ws: string) =>
  (await pool.query("SELECT to_char(month, 'YYYY-MM') AS month, kind, micros::int, cents, invoice_id, item_id IS NOT NULL AS billed, finalized_at IS NOT NULL AS finalized FROM app.ai_billed WHERE workspace_id = $1 ORDER BY month, id", [ws])).rows;
const unbilled = async (ws: string) => (await pool.query("SELECT count(*)::int AS n FROM app.ai_usage WHERE workspace_id = $1 AND payer = 'customer' AND billed_id IS NULL", [ws])).rows[0].n as number;
const amounts = (invoice: string) => stand.itemsOf(invoice).map((i) => i.amount);
/** A month `back` months before the real one, as YYYY-MM-01. */
function monthsAgo(back: number): string {
  const d = new Date();
  return monthOf(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - back, 1)));
}

describe("positive", () => {
  it("bills each month that ended on a renewal, to the micro-dollar, rounded once, never discounted", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-11-01", 1_234_567);
    await used(ws, "2026-11-01", 2_000_004);
    await used(ws, "2026-12-01", 4_120_000);
    await used(ws, "2027-01-01", 999_999);
    const invoice = await stand.renew(sub!, { send: false });
    expect(await ai.renewal(invoice.id)).toBe(2);
    const items = stand.itemsOf(invoice.id);
    expect(items.map((i) => [i.amount, i.currency, i.description, i.discountable])).toEqual([
      [323, "usd", "Managed AI, November 2026: $3.23 (provider list price $2.94 + 10%)", false],
      [412, "usd", "Managed AI, December 2026: $4.12 (provider list price $3.75 + 10%)", false],
    ]);
    expect(items[1]!.period).toEqual({ start: Date.UTC(2026, 11, 1) / 1000, end: Date.UTC(2027, 0, 1) / 1000 });
    expect(await ledger(ws)).toEqual([
      { month: "2026-11", kind: "renewal", micros: 3_234_571, cents: 323, invoice_id: invoice.id, billed: true, finalized: false },
      { month: "2026-12", kind: "renewal", micros: 4_120_000, cents: 412, invoice_id: invoice.id, billed: true, finalized: false },
    ]);
    // January is still going: it waits for the next renewal.
    expect(await unbilled(ws)).toBe(1);
  });

  it("puts the lines on through the webhook, before answering invoice.created", async () => {
    const { ws, sub } = await paying();
    await used(ws, monthsAgo(2), 2_500_000);
    const invoice = await stand.renew(sub!);
    expect(stand.events.at(-1)).toMatchObject({ type: "invoice.created", status: 200 });
    expect(amounts(invoice.id)).toEqual([250]);
    expect(await billing.billRenewal(invoice.id)).toBe(1);
    expect(amounts(invoice.id)).toEqual([250]);
  });

  it("once the subscription ended, the nightly check bills everything left, the month in progress too, and charges it", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus, sub } = await paying();
    await used(ws, "2026-12-01", 3_000_000);
    await used(ws, "2027-01-01", 1_100_000, { at: new Date("2027-01-17T09:00:00Z") });
    await stand.update(sub!, { status: "canceled" }, false);
    await ai.nightly(cus, false);
    const final = [...stand.invoices.values()].find((i) => i.metadata["flat_ai_final"] === ws)!;
    expect(final.status).toBe("paid");
    expect(final.billingReason).toBe("manual");
    expect(amounts(final.id)).toEqual([300, 110]);
    expect((await ledger(ws)).map((r) => [r.month, r.kind, r.cents, r.billed, r.finalized])).toEqual([
      ["2026-12", "final", 300, true, true],
      ["2027-01", "final", 110, true, true],
    ]);
    expect(await unbilled(ws)).toBe(0);
  });

  it("runs from the nightly check for every customer, after syncing it", async () => {
    const { ws, sub } = await paying();
    await used(ws, monthsAgo(1), 900_000);
    await stand.update(sub!, { status: "canceled" }, false);
    await billing.checkAll();
    expect((await ledger(ws)).map((r) => [r.kind, r.cents, r.finalized])).toEqual([["final", 90, true]]);
  });

  it("works out cents, words and periods", () => {
    expect([centsOf(0), centsOf(4_999), centsOf(5_000), centsOf(10_000), centsOf(4_115_000)]).toEqual([0, 0, 1, 1, 412]);
    expect(lineWords("2027-02-01", 1100)).toBe("Managed AI, February 2027: $11.00 (provider list price $10.00 + 10%)");
    expect(periodOf("2028-02-01")).toEqual({ start: Date.UTC(2028, 1, 1) / 1000, end: Date.UTC(2028, 2, 1) / 1000 });
    expect(periodOf("2026-12-01").end).toBe(Date.UTC(2027, 0, 1) / 1000);
  });
});

describe("positive, the plan screen", () => {
  it("shows a paying workspace what it used this month and what isn't billed yet; a comped one what we paid for", async () => {
    const at = new Date();
    const { ws, sub } = await paying();
    await billing.syncCustomer((await stand.subscriptions.get(sub!))!.customer);
    await used(ws, monthOf(at), 1_250_000, { at });
    await used(ws, monthOf(at), 3_000_000, { payer: "us", at });
    await used(ws, monthsAgo(1), 700_000);
    expect((await planView(pool, ws, 1, at)).billing.ai).toEqual({ billed: true, monthMicros: 1_250_000, unbilledMicros: 1_950_000 });
    await stand.update(sub!, { status: "canceled" });
    // Free now, with no managed AI, but something is still to be billed.
    expect((await planView(pool, ws, 1, at)).billing.ai).toEqual({ billed: false, monthMicros: 3_000_000, unbilledMicros: 1_950_000 });
    const free = await paying(false);
    expect((await planView(pool, free.ws, 1, at)).billing.ai).toBeNull();
  });
});

describe("negative", () => {
  it("adds nothing to a first invoice, a change's proration, or an invoice of a customer we don't know", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-12-01", 1_000_000);
    for (const reason of ["subscription_create", "subscription_update", "manual", "subscription_threshold"]) {
      const invoice = await stand.renew(sub!, { send: false, billingReason: reason });
      expect(await ai.renewal(invoice.id), reason).toBe(0);
      expect(stand.itemsOf(invoice.id)).toEqual([]);
    }
    expect(await ai.renewal("in_missing000")).toBe(0);
    const stranger = await stand.subscribe("cus_stranger000", lookupKey("team"));
    expect(await ai.renewal((await stand.renew(stranger.id, { send: false })).id)).toBe(0);
    expect(await unbilled(ws)).toBe(1);
  });

  it("never bills what we pay for, or a workspace's own key", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-12-01", 5_000_000, { payer: "us" });
    await used(ws, "2026-12-01", 5_000_000, { payer: "none" });
    await used(ws, "2026-12-01", 700_000);
    const invoice = await stand.renew(sub!, { send: false });
    await ai.renewal(invoice.id);
    expect(amounts(invoice.id)).toEqual([70]);
  });

  it("gives the month back when the invoice was finalized before its line went on, and bills it next time", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-12-01", 2_000_000);
    const late = await stand.renew(sub!, { send: false });
    stand.finalize(late.id);
    expect(await ai.renewal(late.id)).toBe(0);
    expect(await ledger(ws)).toEqual([]);
    // Finalized between the ledger row and the line: the row is given back.
    const racing = await stand.renew(sub!, { send: false });
    stand.beforeNext("POST /v1/invoiceitems", () => stand.finalize(racing.id));
    expect(await ai.renewal(racing.id)).toBe(0);
    expect(await ledger(ws)).toEqual([]);
    expect(stand.itemsOf(racing.id)).toEqual([]);
    expect(logged.at(-1)).toMatch(/was finalized before managed AI's line for 2026-12-01 went on it/);
    const next = await stand.renew(sub!, { send: false });
    expect(await ai.renewal(next.id)).toBe(1);
    expect(amounts(next.id)).toEqual([200]);
    expect((await ledger(ws)).filter((r) => r.billed)).toHaveLength(1);
  });

  it("answers invoice.created with 500 while the line can't be added, and adds it once when Stripe sends it again", async () => {
    const { ws, sub } = await paying();
    await used(ws, monthsAgo(2), 1_500_000);
    const invoice = await stand.renew(sub!, { send: false });
    stand.failNext("POST /v1/invoiceitems", 400);
    expect(await stand.send("invoice.created", { id: invoice.id, object: "invoice", customer: invoice.customer })).toBe(500);
    expect(logged.at(-1)).toMatch(/handling invoice\.created .* failed/);
    expect(await stand.send("invoice.created", { id: invoice.id, object: "invoice", customer: invoice.customer })).toBe(200);
    expect(amounts(invoice.id)).toEqual([150]);
  });

  it("tells the operator when a final invoice is declined, and leaves it to Stripe's reminders", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus, sub } = await paying();
    await stand.update(sub!, { status: "canceled" }, false);
    await used(ws, "2026-12-01", 8_000_000);
    stand.declining.add(cus);
    await ai.nightly(cus, false);
    const final = [...stand.invoices.values()].find((i) => i.metadata["flat_ai_final"] === ws)!;
    expect(final.status).toBe("open");
    expect(alerts.at(-1)).toBe("a final invoice for managed AI was declined");
    expect((await ledger(ws))[0]).toMatchObject({ kind: "final", billed: true, finalized: true });
    // Charged once: the next night doesn't try again.
    const before = stand.calls.filter((c) => c.endsWith("/pay")).length;
    await ai.nightly(cus, false);
    expect(stand.calls.filter((c) => c.endsWith("/pay")).length).toBe(before);
  });

  it("charges the final invoice to the subscription's card, and treats a customer without one as declined", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus, sub } = await paying();
    const card = stand.subscriptions.get(sub!)!.paymentMethod;
    await stand.update(sub!, { status: "canceled" }, false);
    await used(ws, "2026-12-01", 1_000_000);
    await ai.nightly(cus, false);
    const final = [...stand.invoices.values()].find((i) => i.metadata["flat_ai_final"] === ws)!;
    expect([final.paymentMethod, final.status]).toEqual([card, "paid"]);
    const none = await paying(false);
    await used(none.ws, "2026-12-01", 1_000_000);
    const told = alerts.length;
    await ai.nightly(none.cus, false);
    expect([...stand.invoices.values()].find((i) => i.metadata["flat_ai_final"] === none.ws)!.status).toBe("open");
    expect(alerts.slice(told)).toEqual(["a final invoice for managed AI was declined"]);
  });

  it("makes no final invoice while the subscription lives", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus } = await paying();
    await used(ws, "2026-12-01", 8_000_000);
    await ai.nightly(cus, true);
    expect(await ledger(ws)).toEqual([]);
  });
});

describe("edge cases", () => {
  it("waits for a month that ended less than a day ago", async () => {
    const { ws, sub } = await paying();
    await used(ws, "2026-12-01", 1_000_000);
    clock = new Date("2027-01-01T23:59:59Z");
    expect(await ai.renewal((await stand.renew(sub!, { send: false })).id)).toBe(0);
    clock = new Date("2027-01-02T00:00:01Z");
    expect(await ai.renewal((await stand.renew(sub!, { send: false })).id)).toBe(1);
  });

  it("adds nothing more for a repeated invoice.created", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-12-01", 1_000_000);
    const invoice = await stand.renew(sub!, { send: false });
    await Promise.all([ai.renewal(invoice.id), ai.renewal(invoice.id), ai.renewal(invoice.id)]);
    expect(await ai.renewal(invoice.id)).toBe(1);
    expect(amounts(invoice.id)).toEqual([100]);
  });

  it("finishes a half-done row without a second line, even after Stripe forgot the idempotency key", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-12-01", 1_000_000);
    await used(ws, "2026-11-01", 3_000_000);
    const invoice = await stand.renew(sub!, { send: false });
    await ai.renewal(invoice.id);
    // The line's id was never written back, a day passed, and the request came in again.
    await pool.query("UPDATE app.ai_billed SET item_id = NULL, billed_at = NULL WHERE workspace_id = $1", [ws]);
    stand.forgetKeys();
    expect(await ai.renewal(invoice.id)).toBe(2);
    expect(amounts(invoice.id)).toEqual([300, 100]);
    // Stopped before the line was added: the nightly check adds it while the invoice is a draft.
    await used(ws, "2026-10-01", 500_000);
    const other = await stand.renew(sub!, { send: false });
    stand.failNext("POST /v1/invoiceitems", 400);
    await expect(ai.renewal(other.id)).rejects.toThrow();
    expect((await ledger(ws)).filter((r) => r.invoice_id === other.id && !r.billed)).toHaveLength(1);
    await ai.nightly((await stand.invoices.get(other.id))!.customer, true);
    expect(amounts(other.id)).toEqual([50]);
  });

  it("never grows a row whose line may already be in Stripe: a request found later waits for the next invoice", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-12-01", 1_000_000);
    const invoice = await stand.renew(sub!, { send: false });
    await ai.renewal(invoice.id);
    // The line went on, its id wasn't written back, and a request of December turned up before Stripe sent the event again.
    await pool.query("UPDATE app.ai_billed SET item_id = NULL, billed_at = NULL WHERE workspace_id = $1", [ws]);
    await used(ws, "2026-12-01", 2_000_000);
    expect(await ai.renewal(invoice.id)).toBe(1);
    expect(amounts(invoice.id)).toEqual([100]);
    expect((await ledger(ws)).map((r) => [r.cents, r.billed])).toEqual([[100, true]]);
    expect(await unbilled(ws)).toBe(1);
  });

  it("two servers adding lines to one invoice at once add each once", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, sub } = await paying();
    await used(ws, "2026-11-01", 3_000_000);
    await used(ws, "2026-12-01", 1_000_000);
    const invoice = await stand.renew(sub!, { send: false });
    const other = createAiBilling({ pool, stripe, alert, log: (m) => logged.push(m), now: () => clock });
    await Promise.all([ai.renewal(invoice.id), other.renewal(invoice.id), other.renewal(invoice.id)]);
    expect(amounts(invoice.id)).toEqual([300, 100]);
    expect((await ledger(ws)).map((r) => r.billed)).toEqual([true, true]);
  });

  it("finishes a deleted workspace's final invoice from the nightly check, found by its customer", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus, sub } = await paying();
    await stand.update(sub!, { status: "canceled" }, false);
    await used(ws, "2026-12-01", 1_000_000);
    stand.failNext("POST /v1/invoices/", 400);
    await expect(ai.nightly(cus, false)).rejects.toThrow();
    const final = [...stand.invoices.values()].find((i) => i.metadata["flat_ai_final"] === ws)!;
    expect(final.status).toBe("draft");
    await pool.query("DELETE FROM app.workspace WHERE id = $1", [ws]);
    await billing.checkAll();
    expect(final.status).toBe("paid");
    expect((await pool.query("SELECT workspace_id, finalized_at IS NOT NULL AS done FROM app.ai_billed WHERE customer_id = $1", [cus])).rows).toEqual([{ workspace_id: null, done: true }]);
  });

  it("the nightly check gives back a row whose invoice went final, or went away, without its line", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus, sub } = await paying();
    await used(ws, "2026-12-01", 1_000_000);
    const invoice = await stand.renew(sub!, { send: false });
    stand.failNext("POST /v1/invoiceitems", 400);
    await expect(ai.renewal(invoice.id)).rejects.toThrow();
    stand.finalize(invoice.id);
    await ai.nightly(cus, true);
    expect(await ledger(ws)).toEqual([]);
    expect(await unbilled(ws)).toBe(1);
    const gone = await stand.renew(sub!, { send: false });
    stand.failNext("POST /v1/invoiceitems", 400);
    await expect(ai.renewal(gone.id)).rejects.toThrow();
    stand.invoices.delete(gone.id);
    await ai.nightly(cus, true);
    expect(await unbilled(ws)).toBe(1);
  });

  it("holds the final invoice while a request is still running, and waives one under the smallest charge", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus } = await paying(false);
    await used(ws, "2027-01-01", 2_000_000);
    await used(ws, "2027-01-01", 100_000, { state: "reserved", at: new Date("2027-01-17T09:55:00Z") });
    await ai.nightly(cus, false);
    expect(await ledger(ws)).toEqual([]);
    // Until fifteen minutes are over, its answer may still come.
    clock = new Date("2027-01-17T10:09:00Z");
    await ai.nightly(cus, false);
    expect(await ledger(ws)).toEqual([]);
    // Then the meter charges the reservation and the invoice goes out.
    clock = new Date("2027-01-17T10:11:00Z");
    await ai.nightly(cus, false);
    expect((await ledger(ws)).map((r) => r.cents)).toEqual([210]);
    const small = await paying(false);
    await used(small.ws, "2027-01-01", MIN_CHARGE_CENTS * 10_000 - 5_001);
    await ai.nightly(small.cus, false);
    expect(await ledger(small.ws)).toEqual([{ month: "2027-01", kind: "waived", micros: 494_999, cents: 49, invoice_id: null, billed: false, finalized: false }]);
    expect([...stand.invoices.values()].some((i) => i.customer === small.cus)).toBe(false);
    expect(logged.at(-1)).toMatch(/waived/);
  });

  it("bills a month split by a resubscription in its two parts, each once", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus } = await paying(false);
    await used(ws, "2027-01-01", 1_000_000);
    await ai.nightly(cus, false);
    const sub = await stand.subscribe(cus, lookupKey("team"));
    await used(ws, "2027-01-01", 2_000_000, { at: new Date("2027-01-20T12:00:00Z") });
    clock = new Date("2027-02-17T10:00:00Z");
    const invoice = await stand.renew(sub.id, { send: false });
    await ai.renewal(invoice.id);
    expect((await ledger(ws)).map((r) => [r.kind, r.cents])).toEqual([
      ["final", 100],
      ["renewal", 200],
    ]);
    expect(amounts(invoice.id)).toEqual([200]);
  });

  it("keeps a workspace's unbilled requests past 13 months, and its ledger after it is deleted", async () => {
    clock = new Date("2027-01-17T10:00:00Z");
    const { ws, cus, sub } = await paying();
    await used(ws, "2025-10-01", 1_000_000);
    await used(ws, "2025-10-01", 1_000_000, { payer: "us" });
    await sweep(pool, clock);
    expect(await unbilled(ws)).toBe(1);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.ai_usage WHERE workspace_id = $1 AND payer = 'us'", [ws])).rows[0].n).toBe(0);
    await ai.renewal((await stand.renew(sub!, { send: false })).id);
    await pool.query("DELETE FROM app.workspace WHERE id = $1", [ws]);
    expect((await pool.query("SELECT workspace_id, cents FROM app.ai_billed WHERE customer_id = $1", [cus])).rows).toEqual([{ workspace_id: null, cents: 100 }]);
  });
});

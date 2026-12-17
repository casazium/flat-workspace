import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type Stripe from "stripe";
import type { StripeApi } from "./api.ts";
import type { Billing } from "./billing.ts";

/**
 * Stripe's events (M7 PR 2; docs/design/m7-beta.md, "Webhooks"; decision 0089), at `POST /api/stripe/webhook`:
 *
 * - In its own scope, with JSON read as raw bytes (the signature is over them) and a larger body limit; out of the
 *   per-address rate limits, since every call comes from Stripe's few addresses.
 * - The signature and its age are checked first, before any work or any database read.
 * - The work is done before the answer: a sync takes well under a second. A 2xx means it's done; an error makes
 *   Stripe try again. An event is marked done only after it succeeds, so a repeat of a done one does nothing.
 * - Payloads are never trusted for state: an event only names the customer whose subscriptions are re-read.
 */
export const WEBHOOK_PATH = "/api/stripe/webhook";
/** Stripe's events are a few kilobytes; a subscription with many items is still far under this. */
export const WEBHOOK_BODY_LIMIT = 1024 * 1024;

/** The events that can change a workspace's plan: each re-reads its customer. */
export const SYNCED_EVENTS: ReadonlySet<string> = new Set([
  "checkout.session.completed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
]);
/**
 * Every event the endpoint should be sent, for whoever sets it up in Stripe's dashboard. `invoice.created` puts managed
 * AI's lines on a renewal while it is a draft (M7 PR 3); Stripe holds the invoice until the event is answered, for up
 * to 72 hours, so a failure answers 500 and Stripe tries again.
 */
export const ENDPOINT_EVENTS: readonly string[] = [...SYNCED_EVENTS, "invoice.created"];

export type WebhookDeps = {
  readonly pool: pg.Pool;
  readonly stripe: StripeApi | null;
  readonly billing: Billing | null;
  readonly log?: (message: string, error?: unknown) => void;
};

/** The customer an event is about, from the object it carries; null for an event about none. */
export function customerOfEvent(event: Stripe.Event): string | null {
  const object = event.data.object as { customer?: string | { id: string } | null; mode?: string };
  if (event.type === "checkout.session.completed" && object.mode !== "subscription") return null;
  const c = object.customer;
  return c === null || c === undefined ? null : typeof c === "string" ? c : c.id;
}

export function registerStripeWebhook(app: FastifyInstance, deps: WebhookDeps): void {
  const log = deps.log ?? ((message: string, error?: unknown) => console.error(message, error ?? ""));
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: WEBHOOK_BODY_LIMIT }, (_request, body, done) => done(null, body));
    scope.post(WEBHOOK_PATH, { bodyLimit: WEBHOOK_BODY_LIMIT }, async (request, reply) => {
      const { stripe, billing } = deps;
      if (stripe === null || billing === null) return reply.code(404).send({ error: "billing is off" });
      const signature = request.headers["stripe-signature"];
      if (typeof signature !== "string" || !Buffer.isBuffer(request.body)) return reply.code(400).send({ error: "not a signed Stripe event" });
      let event: Stripe.Event;
      try {
        event = stripe.event(request.body, signature);
      } catch {
        // A wrong secret, a body changed on the way, a replay past the tolerance, or the other mode's event.
        return reply.code(400).send({ error: "the event's signature doesn't check" });
      }
      const seen = await deps.pool.query<{ done_at: Date | null }>("SELECT done_at FROM app.stripe_event WHERE id = $1", [event.id]);
      if (seen.rows[0]?.done_at != null) return { received: true, repeat: true };
      if (seen.rowCount === 0) await deps.pool.query("INSERT INTO app.stripe_event (id, type) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [event.id, event.type]);
      try {
        const customer = SYNCED_EVENTS.has(event.type) ? customerOfEvent(event) : null;
        if (customer !== null) await billing.syncCustomer(customer, "stripe");
        // Before the answer: Stripe holds a renewal invoice as a draft until its `invoice.created` is answered.
        if (event.type === "invoice.created") await billing.billRenewal((event.data.object as { id: string }).id);
      } catch (error) {
        log(`server: billing: handling ${event.type} ${event.id} failed; Stripe will send it again`, error);
        return reply.code(500).send({ error: "handling the event failed" });
      }
      await deps.pool.query("UPDATE app.stripe_event SET done_at = now() WHERE id = $1 AND done_at IS NULL", [event.id]);
      return { received: true };
    });
  });
}

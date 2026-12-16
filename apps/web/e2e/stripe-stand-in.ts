import { stripeApi } from "../../server/src/stripe/api.ts";
import { lookupKey } from "../../server/src/stripe/billing.ts";
import { startStripe, type StandIn } from "../../server/src/stripe/stand-in.ts";

/**
 * The stand-in for Stripe in the end-to-end tests (M7 PR 2; decision 0089): apps/server's own, on a fixed port, with
 * the prices and portal settings `admin stripe-setup` would make, sending its signed events to the e2e API server.
 * Made-up keys in Stripe's shapes: no real key is ever in the repository.
 */
export const STRIPE_PORT = 4325;
export const STRIPE_STAND_IN = `http://127.0.0.1:${STRIPE_PORT}`;
export const STRIPE_ENV = { STRIPE_URL: STRIPE_STAND_IN, STRIPE_SECRET_KEY: "sk_test_e2estandin000000", STRIPE_WEBHOOK_SECRET: "whsec_e2estandin000000" };

export async function startStripeStandIn(publicUrl: string): Promise<StandIn> {
  const stand = await startStripe({ port: STRIPE_PORT, webhookUrl: "http://127.0.0.1:4323/api/stripe/webhook", webhookSecret: STRIPE_ENV.STRIPE_WEBHOOK_SECRET });
  const api = stripeApi({ secretKey: STRIPE_ENV.STRIPE_SECRET_KEY, webhookSecret: STRIPE_ENV.STRIPE_WEBHOOK_SECRET, url: stand.url, alertEmail: null });
  const prices: string[] = [];
  for (const [plan, name, cents] of [
    ["starter", "Starter", 3900],
    ["team", "Team", 9900],
    ["business", "Business", 24900],
  ] as const) {
    const { price } = await api.ensurePrice({ lookupKey: lookupKey(plan), name, monthlyCents: cents, plan });
    if (plan !== "business") prices.push(price);
  }
  await api.ensurePortal(prices, `${publicUrl}/plan`);
  return stand;
}

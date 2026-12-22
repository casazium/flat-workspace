import { testDatabase } from "@workspace/db/testing";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runAdmin } from "../admin/admin.ts";
import { createInvite } from "../invites.ts";
import { stripeApi, type StripeApi } from "../stripe/api.ts";
import { BillingError, createBilling, lookupKey, type Billing } from "../stripe/billing.ts";
import { startStripe, type StandIn } from "../stripe/stand-in.ts";
import { registerStripeWebhook, WEBHOOK_PATH, type WebhookDeps } from "../stripe/webhook.ts";
import { FRESH_SIGN_IN_MINUTES, isDeleted } from "./deletion.ts";
import { registerDeletion } from "./route.ts";

/**
 * The deletion routes and the operator's commands (M7 PR 4; decision 0092), with Stripe's stand-in behind the real
 * SDK: a deleted workspace's subscription is cancelled with no refund, its unbilled managed AI goes on a final invoice,
 * and a cancellation that fails is made by the next sync.
 */
const db = await testDatabase();
const pool = db.pool;
const SECRET = "whsec_testsecret0123456789";
const KEY = "sk_test_0123456789abcdef";
const PUBLIC = "https://app.example.test";
const NOW = new Date("2027-01-17T10:00:00Z");

const logged: string[] = [];
const hookApp = Fastify();
const hook: { -readonly [K in keyof WebhookDeps]: WebhookDeps[K] } = { pool, stripe: null, billing: null, log: (m) => logged.push(m) };
registerStripeWebhook(hookApp, hook);
await hookApp.listen({ port: 0, host: "127.0.0.1" });
const stand: StandIn = await startStripe({ webhookUrl: `http://127.0.0.1:${(hookApp.server.address() as { port: number }).port}${WEBHOOK_PATH}`, webhookSecret: SECRET });
const stripe: StripeApi = stripeApi({ secretKey: KEY, webhookSecret: SECRET, url: stand.url, alertEmail: null });
const billing: Billing = createBilling({ pool, stripe, publicUrl: PUBLIC, freeStorageBytes: 1_000_000, log: (m) => logged.push(m) });
hook.stripe = stripe;
hook.billing = billing;

beforeAll(async () => {
  expect(await runAdmin(["stripe-setup"], pool, PUBLIC, () => {}, 1_000_000, { stripe, billing })).toBe(0);
});
afterAll(async () => {
  await stand.close();
  await hookApp.close();
  await db.drop();
});

/** Who the fake session is, and how long ago they signed in. */
type As = { userId: string; workspaceId: string; role: string; signedInMinutesAgo: number };
function appFor(as: As, withBilling: Billing | null = billing): FastifyInstance {
  // As the real app is: unknown fields refused, nothing coerced (app.ts).
  const app = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  registerDeletion(app, {
    pool,
    billing: withBilling,
    now: () => NOW,
    log: (m) => logged.push(m),
    session: async () => ({ userId: as.userId, userName: as.userId, workspaceId: as.workspaceId, workspaceName: "", role: as.role as never }),
    signedIn: async () => ({ id: as.userId, signedInAt: new Date(NOW.getTime() - as.signedInMinutesAgo * 60_000) }),
  });
  return app;
}

let n = 0;
async function person(): Promise<string> {
  const id = `u_d${++n}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [id]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $1)", [id]);
  return id;
}
async function workspace(role = "owner"): Promise<{ ws: string; owner: string; name: string }> {
  const ws = `w_d${++n}`;
  const name = `Space ${n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [ws, name]);
  const owner = await person();
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, owner, role]);
  return { ws, owner, name };
}
/** A workspace paying for Team through Stripe, its plan synced. */
async function paying(): Promise<{ ws: string; owner: string; name: string; cus: string; sub: string }> {
  const w = await workspace();
  const cus = await billing.ensureCustomer(w.ws, w.name);
  const sub = (await stand.subscribe(cus, lookupKey("team"))).id;
  await billing.syncCustomer(cus);
  return { ...w, cus, sub };
}
async function used(ws: string, micros: number): Promise<void> {
  await pool.query(
    `INSERT INTO app.ai_usage (workspace_id, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at, payer)
       VALUES ($1, date_trunc('month', now())::date, 'inline', 'managed', 'm', 'settled', $2, $2, now(), 'customer')`,
    [ws, micros],
  );
}
const status = (sub: string) => stand.subscriptions.get(sub)!.status;
const plan = async (ws: string) => (await pool.query("SELECT plan, stripe_status FROM app.workspace_plan WHERE workspace_id = $1", [ws])).rows[0];
const deleteBody = (name: unknown) => ({ method: "POST" as const, url: "/api/workspace/delete", payload: { name } });

describe("positive", () => {
  it("an owner deletes a paying workspace: the subscription ends now without a refund, and unbilled managed AI goes on a final invoice", async () => {
    const w = await paying();
    await used(w.ws, 5_000_000);
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 600 });

    const res = await app.inject(deleteBody(w.name));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: true });
    expect(await isDeleted(pool, w.ws)).toBe(true);
    expect(status(w.sub)).toBe("canceled");
    expect(stand.payments.filter((p) => p.refunded)).toEqual([]);
    expect(await plan(w.ws)).toEqual({ plan: "free", stripe_status: "canceled" });
    const final = [...stand.invoices.values()].find((i) => i.metadata["flat_ai_final"] === w.ws);
    expect(final?.status).toBe("paid");
    expect(stand.itemsOf(final!.id).map((i) => i.amount)).toEqual([500]);
    // Recorded as the deletion's change, not as one Stripe made.
    const changes = await pool.query<{ made_by: string }>("SELECT made_by FROM app.workspace_plan_change WHERE workspace_id = $1 ORDER BY id DESC LIMIT 1", [w.ws]);
    expect(changes.rows[0]?.made_by).toBe("deletion");
    await app.close();
  });

  it("tells what deleting an account would do, then deletes it within minutes of signing in, ending a paid workspace it leaves empty", async () => {
    const w = await paying();
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 1 });

    const view = await app.inject({ method: "GET", url: "/api/account/deletion" });
    expect(view.json()).toEqual({ blockers: [], deletes: [{ id: w.ws, name: w.name }], signInNeeded: false });
    const res = await app.inject({ method: "POST", url: "/api/account/delete", payload: {} });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: true, workspaces: [{ id: w.ws, name: w.name }] });
    expect(res.headers["clear-site-data"]).toBe('"cache"');
    expect((await pool.query(`SELECT 1 FROM auth."user" WHERE id = $1`, [w.owner])).rowCount).toBe(0);
    expect(await isDeleted(pool, w.ws)).toBe(true);
    expect(status(w.sub)).toBe("canceled");
    await app.close();
  });

  it("lets the operator delete a workspace and undo it; the undo brings members back on Free, as the subscription stays ended", async () => {
    const w = await paying();
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    expect(await runAdmin(["delete-workspace", w.ws], pool, PUBLIC, print, 1_000_000, { stripe, billing })).toBe(0);
    expect(lines.at(-1)).toBe(`deleted ${w.ws}: 1 member removed; purged after 30 days unless restored`);
    expect(status(w.sub)).toBe("canceled");
    expect(await runAdmin(["plan", w.ws], pool, PUBLIC, print, 1_000_000)).toBe(0);
    expect(lines.at(-2)).toMatch(new RegExp(`^${w.ws} was deleted .*, and is purged 30 days after unless restored$`));
    expect(await runAdmin(["restore-workspace", w.ws], pool, PUBLIC, print, 1_000_000)).toBe(0);
    expect(lines.at(-1)).toMatch(new RegExp(`^restored ${w.ws}, deleted \\S+: 1 member back$`));
    expect(await isDeleted(pool, w.ws)).toBe(false);
    expect(await plan(w.ws)).toEqual({ plan: "free", stripe_status: "canceled" });
  });
});

describe("negative", () => {
  it("refuses a member, an admin, a wrong name, and a body that isn't just the name", async () => {
    const w = await workspace();
    for (const role of ["member", "admin", "guest"]) {
      const other = await person();
      await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [w.ws, other, role]);
      const app = appFor({ userId: other, workspaceId: w.ws, role, signedInMinutesAgo: 0 });
      expect((await app.inject(deleteBody(w.name))).statusCode).toBe(403);
      await app.close();
    }
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 0 });
    const wrong = await app.inject(deleteBody(w.name.toUpperCase()));
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().message).toBe(`type the workspace's name exactly to delete it: it's called "${w.name}"`);
    expect((await app.inject(deleteBody(""))).statusCode).toBe(400);
    expect((await app.inject(deleteBody(42))).statusCode).toBe(400);
    expect((await app.inject(deleteBody("x".repeat(401)))).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/workspace/delete", payload: { name: w.name, now: true } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/workspace/delete", payload: {} })).statusCode).toBe(400);
    expect(await isDeleted(pool, w.ws)).toBe(false);
    await app.close();
  });

  it("asks for a fresh sign-in before deleting an account, deleting nothing meanwhile", async () => {
    const w = await workspace();
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 60 });
    expect((await app.inject({ method: "GET", url: "/api/account/deletion" })).json()).toMatchObject({ signInNeeded: true });
    const res = await app.inject({ method: "POST", url: "/api/account/delete", payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: "sign_in_again" });
    expect(res.headers["clear-site-data"]).toBeUndefined();
    expect((await app.inject({ method: "POST", url: "/api/account/delete", payload: { confirm: true } })).statusCode).toBe(400);
    expect((await pool.query(`SELECT 1 FROM auth."user" WHERE id = $1`, [w.owner])).rowCount).toBe(1);
    expect(await isDeleted(pool, w.ws)).toBe(false);
    await app.close();
  });

  it("refuses the only owner of a workspace others are in", async () => {
    const w = await workspace();
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [w.ws, await person()]);
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 0 });
    expect((await app.inject({ method: "GET", url: "/api/account/deletion" })).json()).toEqual({ blockers: [{ id: w.ws, name: w.name }], deletes: [], signInNeeded: false });
    const res = await app.inject({ method: "POST", url: "/api/account/delete", payload: {} });
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain(w.name);
    await app.close();
  });

  it("keeps a deletion when Stripe fails, and the next sync cancels the subscription", async () => {
    const w = await paying();
    // The SDK tries three times.
    for (let i = 0; i < 3; i++) stand.failNext("DELETE /v1/subscriptions", 500);
    logged.length = 0;
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 0 });
    expect((await app.inject(deleteBody(w.name))).statusCode).toBe(200);
    expect(await isDeleted(pool, w.ws)).toBe(true);
    expect(status(w.sub)).toBe("active");
    expect(logged.some((m) => m.includes(`ending the subscription of deleted workspace ${w.ws} failed`))).toBe(true);
    // The nightly check, or any event, ends it.
    await billing.checkAll();
    expect(status(w.sub)).toBe("canceled");
    // Bought before the deletion, so it isn't refunded.
    expect(stand.payments.find((p) => p.invoice === stand.subscriptions.get(w.sub)?.latestInvoice)?.refunded).toBe(false);
    await app.close();
  });

  it("sells nothing to a deleted workspace, and the operator can't invite to it or set its plan", async () => {
    const w = await workspace();
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 0 });
    await app.inject(deleteBody(w.name));
    const error = await billing.startCheckout(w.ws, w.name, "team").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BillingError);
    expect((error as BillingError).statusCode).toBe(409);
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    expect(await runAdmin(["invite", w.ws, "Again", "--role", "owner"], pool, PUBLIC, print)).toBe(1);
    expect(await runAdmin(["plan", w.ws, "team"], pool, PUBLIC, print)).toBe(1);
    expect(lines).toEqual([`${w.ws} is deleted: restore it first (admin restore-workspace)`, `${w.ws} is deleted: restore it first (admin restore-workspace)`]);
    expect(await runAdmin(["delete-workspace", w.ws], pool, PUBLIC, print)).toBe(1);
    expect(lines.at(-1)).toBe(`${w.ws} is already deleted`);
    expect(await runAdmin(["restore-workspace", "w_nothing"], pool, PUBLIC, print)).toBe(1);
    expect(await runAdmin(["restore-workspace"], pool, PUBLIC, print)).toBe(2);
    expect(await runAdmin(["restore-workspace", w.ws, "--everything"], pool, PUBLIC, print)).toBe(2);
    expect(await runAdmin(["delete-workspace", w.ws, "--force"], pool, PUBLIC, print)).toBe(2);
    expect(await runAdmin(["seed-database", w.ws], pool, PUBLIC, print)).toBe(1);
    expect(lines.at(-1)).toBe(`${w.ws} is deleted: restore it first (admin restore-workspace)`);
    await app.close();
  });

  it("won't undo a deletion nobody would come back to, unless forced, and then says an owner is needed", async () => {
    const w = await workspace();
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 0 });
    await app.inject(deleteBody(w.name));
    expect((await app.inject({ method: "POST", url: "/api/account/delete", payload: {} })).statusCode).toBe(200);
    const lines: string[] = [];
    const print = (line: string) => void lines.push(line);
    expect(await runAdmin(["restore-workspace", w.ws], pool, PUBLIC, print)).toBe(1);
    expect(lines.at(-1)).toBe(`nobody would come back to ${w.ws}: their accounts are deleted. Restore it with --force, then invite an owner`);
    expect(await isDeleted(pool, w.ws)).toBe(true);
    expect(await runAdmin(["restore-workspace", w.ws, "--force"], pool, PUBLIC, print)).toBe(0);
    expect(lines.slice(-2)).toEqual([expect.stringMatching(new RegExp(`^restored ${w.ws}, deleted \\S+: 0 members back$`)), `nobody is in it: invite an owner next (admin invite ${w.ws} <name> --role owner)`]);
    expect(await isDeleted(pool, w.ws)).toBe(false);
    await app.close();
  });
});

describe("edge cases", () => {
  it(`takes a sign-in exactly ${FRESH_SIGN_IN_MINUTES} minutes old, and not one a moment older`, async () => {
    const old = await workspace();
    const late = appFor({ userId: old.owner, workspaceId: old.ws, role: "owner", signedInMinutesAgo: FRESH_SIGN_IN_MINUTES + 1 / 60_000 });
    expect((await late.inject({ method: "POST", url: "/api/account/delete", payload: {} })).statusCode).toBe(403);
    const edge = appFor({ userId: old.owner, workspaceId: old.ws, role: "owner", signedInMinutesAgo: FRESH_SIGN_IN_MINUTES });
    expect((await edge.inject({ method: "POST", url: "/api/account/delete", payload: {} })).statusCode).toBe(200);
    await late.close();
    await edge.close();
  });

  it("works with billing off, and for a workspace that never had a Stripe customer", async () => {
    const off = await workspace();
    const a = appFor({ userId: off.owner, workspaceId: off.ws, role: "owner", signedInMinutesAgo: 0 }, null);
    expect((await a.inject(deleteBody(off.name))).statusCode).toBe(200);
    const free = await workspace();
    const b = appFor({ userId: free.owner, workspaceId: free.ws, role: "owner", signedInMinutesAgo: 0 });
    expect((await b.inject(deleteBody(` ${free.name} `))).statusCode).toBe(200);
    expect(await isDeleted(pool, free.ws)).toBe(true);
    const c = appFor({ userId: (await workspace()).owner, workspaceId: "", role: "owner", signedInMinutesAgo: 0 }, null);
    expect((await c.inject({ method: "POST", url: "/api/account/delete", payload: {} })).statusCode).toBe(200);
    await a.close();
    await b.close();
    await c.close();
  });

  it("ends a subscription made live again after the deletion, at its next event", async () => {
    const w = await paying();
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 0 });
    await app.inject(deleteBody(w.name));
    expect(status(w.sub)).toBe("canceled");
    // A second subscription, as a Checkout opened before the deletion and paid after it would make.
    const late = await stand.subscribe(w.cus, lookupKey("team"), { send: true, created: Math.ceil(Date.now() / 1000) + 1 });
    await expect.poll(() => status(late.id)).toBe("canceled");
    expect(await plan(w.ws)).toMatchObject({ plan: "free" });
    // It bought nothing, so it's refunded in full; the first, bought before, isn't.
    await expect.poll(() => stand.payments.find((p) => p.invoice === late.latestInvoice)?.refunded).toBe(true);
    expect(stand.payments.find((p) => p.invoice === stand.subscriptions.get(w.sub)?.latestInvoice)?.refunded).toBe(false);
    await app.close();
  });

  it("leaves an invite made before a deletion unusable after an undo", async () => {
    const w = await workspace();
    const invite = await createInvite(pool, w.ws, { role: "member" });
    const app = appFor({ userId: w.owner, workspaceId: w.ws, role: "owner", signedInMinutesAgo: 0 });
    await app.inject(deleteBody(w.name));
    expect(await runAdmin(["restore-workspace", w.ws], pool, PUBLIC, () => {})).toBe(0);
    expect((await pool.query("SELECT revoked_at IS NOT NULL AS r FROM app.invite WHERE id = $1", [invite.id])).rows[0]).toEqual({ r: true });
    await app.close();
  });
});

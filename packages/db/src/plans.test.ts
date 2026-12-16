import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0035 (M7 PR 1, decision 0088): which plan a workspace is on and every change of it, the history a
 * workspace keeps worked out from that log, versions without a stamped expiry, notices about the plan, and the
 * workspaces already there comped Team for 12 months.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const NOW = new Date("2027-03-01T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);
const plan = (over: Record<string, unknown> = {}) => {
  const r = { plan: "team", source: "comped", stripe_status: null, period_end: null, comped_until: daysAgo(-30), ...over };
  return q("INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status, period_end, comped_until) VALUES ('w1', $1, $2, $3, $4, $5)", [
    r.plan,
    r.source,
    r.stripe_status,
    r.period_end,
    r.comped_until,
  ]);
};
const change = (at: Date, plan: string, days: number, over: Record<string, unknown> = {}) => {
  const r = { source: plan === "free" ? "free" : "comped", made_by: "operator", comped_until: plan === "free" ? null : daysAgo(-365), workspace: "w1", ...over };
  return q("INSERT INTO app.workspace_plan_change (workspace_id, at, plan, source, history_days, made_by, comped_until) VALUES ($1, $2, $3, $4, $5, $6, $7)", [
    r.workspace,
    at,
    plan,
    r.source,
    days,
    r.made_by,
    r.comped_until,
  ]);
};
const historyDays = async (at: Date, workspace = "w1") => (await q("SELECT app.workspace_history_days($1, $2, 7) AS d", [workspace, at])).rows[0]!.d as number;
const planAt = async (at: Date, workspace = "w1") => (await q("SELECT app.workspace_plan_at($1, $2) AS p", [workspace, at])).rows[0]!.p as string;
const member = (user: string, role: string) => q("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ('w1', $1, $2, $1)", [user, role]);
const notice = (user: string, id = `${user}-n`) => q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind, excerpt) VALUES ($1, $2, 'w1', NULL, 'plan', 'members:4:3')", [id, user]);
const left = async () => (await q("SELECT id FROM app.notification ORDER BY id")).rows.map((r: { id: string }) => r.id);

beforeAll(async () => {
  db = await testDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.workspace");
  await q('DELETE FROM auth."user"');
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  for (const u of ["ada", "ben", "cy"]) await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
  await member("ada", "owner");
  await member("ben", "admin");
  await member("cy", "member");
});

describe("positive", () => {
  it("keeps a workspace's plan, and gives the plan in force at a moment", async () => {
    await plan({ comped_until: daysAgo(-30) });
    expect([await planAt(NOW), await planAt(daysAgo(-29)), await planAt(NOW, "w2")]).toEqual(["team", "team", "free"]);
    await q("UPDATE app.workspace_plan SET plan = 'starter', source = 'stripe', stripe_status = 'active', period_end = $1, comped_until = NULL, subscription_id = 'sub_1'", [daysAgo(-10)]);
    expect(await planAt(daysAgo(-400))).toBe("starter");
  });

  it("keeps the longest history the workspace had in the last 90 days, from its log", async () => {
    // Free before any change; Team from 200 days ago; Free from 30 days ago.
    expect(await historyDays(NOW)).toBe(7);
    await change(daysAgo(200), "team", 365);
    expect(await historyDays(NOW)).toBe(365);
    await change(daysAgo(30), "free", 7);
    expect(await historyDays(NOW)).toBe(365);
    expect(await historyDays(daysAgo(-59))).toBe(365);
    expect(await historyDays(daysAgo(-61))).toBe(7);
    // Another workspace's log is its own.
    expect(await historyDays(NOW, "w2")).toBe(7);
  });

  it("lets a plan notice and its person's inbox item be written, and keeps versions with no expiry", async () => {
    await notice("ada");
    await q("INSERT INTO app.plan_notice (workspace_id, about) VALUES ('w1', 'members'), ('w1', 'history:2027-04-10')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Page')");
    await q("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('p1', '\\x0000')");
    await q("INSERT INTO page_bodies.page_history (page_id, snapshot) VALUES ('p1', '\\x0000')");
    expect((await q("SELECT count(*)::int AS n FROM page_bodies.page_history")).rows).toEqual([{ n: 1 }]);
    const columns = (await q("SELECT column_name FROM information_schema.columns WHERE table_schema = 'page_bodies' AND table_name = 'page_history'")).rows.map((r) => r.column_name);
    expect(columns).not.toContain("expires_at");
    expect(await left()).toEqual(["ada-n"]);
  });
});

describe("positive, Stripe (0036)", () => {
  it("keeps a workspace's customer, events seen, a Stripe row on Free and the two new notices", async () => {
    await q("INSERT INTO app.billing_customer (workspace_id, customer_id) VALUES ('w2', 'cus_A1')");
    await q("INSERT INTO app.stripe_event (id, type) VALUES ('evt_1', 'invoice.paid')");
    await q("INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status, subscription_id, cancel_at_period_end) VALUES ('w2', 'free', 'stripe', 'canceled', 'sub_A1', true)");
    expect(await planAt(NOW, "w2")).toBe("free");
    for (const about of ["past_due", "comp_end:2028-02-02"]) await q("INSERT INTO app.plan_notice (workspace_id, about) VALUES ('w2', $1)", [about]);
    await q("DELETE FROM app.workspace_plan WHERE workspace_id = 'w2'");
    await q("DELETE FROM app.plan_notice WHERE workspace_id = 'w2'");
  });
});

describe("negative, Stripe (0036)", () => {
  it("takes no customer, subscription or event id that isn't Stripe's, nor one customer twice", async () => {
    for (const id of ["", "cus_", "sub_1", "cus_a b"]) await expect(q("INSERT INTO app.billing_customer (workspace_id, customer_id) VALUES ('w2', $1)", [id]), id).rejects.toThrow(/check constraint/);
    await q("INSERT INTO app.billing_customer (workspace_id, customer_id) VALUES ('w2', 'cus_B1')");
    await expect(q("INSERT INTO app.billing_customer (workspace_id, customer_id) VALUES ('w1', 'cus_B1')")).rejects.toThrow(/unique/);
    await expect(q("INSERT INTO app.billing_customer (workspace_id, customer_id) VALUES ('w9', 'cus_B2')")).rejects.toThrow(/foreign key/);
    for (const id of ["", "evt_", "ev_1"]) await expect(q("INSERT INTO app.stripe_event (id, type) VALUES ($1, 'x')", [id]), id).rejects.toThrow(/check constraint/);
    await expect(q("INSERT INTO app.stripe_event (id, type) VALUES ('evt_2', '')")).rejects.toThrow(/check constraint/);
    await expect(q("INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status, subscription_id) VALUES ('w2', 'team', 'stripe', 'active', 'cus_1')")).rejects.toThrow(/check constraint/);
    await expect(q("INSERT INTO app.workspace_plan (workspace_id, plan, source, comped_until, subscription_id) VALUES ('w2', 'team', 'comped', now(), 'sub_1')")).rejects.toThrow(/workspace_plan_subscription/);
    for (const about of ["past_due:x", "comp_end", "comp_end:2028-2-2"]) await expect(q("INSERT INTO app.plan_notice (workspace_id, about) VALUES ('w2', $1)", [about]), about).rejects.toThrow(/check constraint/);
    await q("DELETE FROM app.billing_customer WHERE workspace_id = 'w2'");
  });
});

describe("negative", () => {
  it("takes no plan, source or mix of them it doesn't know", async () => {
    for (const bad of [
      { plan: "gold" },
      { source: "gift" },
      { plan: "free", source: "comped" },
      { plan: "team", source: "free", comped_until: null },
      { comped_until: null },
      { plan: "free", source: "free" },
      { source: "stripe" },
      { stripe_status: "active" },
      { period_end: NOW },
      { source: "stripe", comped_until: null, stripe_status: "" },
    ]) {
      await expect(plan(bad), JSON.stringify(bad)).rejects.toThrow(/check constraint/);
    }
  });

  it("logs no change it can't account for", async () => {
    await expect(change(NOW, "gold", 7)).rejects.toThrow(/check constraint/);
    await expect(change(NOW, "team", 0)).rejects.toThrow(/check constraint/);
    await expect(change(NOW, "team", 36501)).rejects.toThrow(/check constraint/);
    await expect(change(NOW, "team", 365, { made_by: "someone" })).rejects.toThrow(/check constraint/);
    await expect(change(NOW, "team", 365, { comped_until: null })).rejects.toThrow(/check constraint/);
    await expect(change(NOW, "team", 365, { workspace: "w9" })).rejects.toThrow(/foreign key/);
  });

  it("takes a plan notice about a page or a thread, or a notice it can't name, nowhere", async () => {
    await expect(q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind) VALUES ('ada', 'w1', NULL, 'billing')")).rejects.toThrow(/notification_kind_check/);
    await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Page')");
    await expect(q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind) VALUES ('ada', 'w1', 'p1', 'plan')")).rejects.toThrow(/notification_page_kind/);
    await expect(q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, thread_id) VALUES ('ada', 'w1', NULL, 'plan', 't1')")).rejects.toThrow(/violates check constraint/);
    for (const about of ["", "history", "history:2027-4-10", "history:2027-04-10 ", "members:3", "gold", "AI"]) {
      await expect(q("INSERT INTO app.plan_notice (workspace_id, about) VALUES ('w1', $1)", [about]), about).rejects.toThrow(/check constraint/);
    }
    await q("INSERT INTO app.plan_notice (workspace_id, about) VALUES ('w1', 'ai')");
    await expect(q("INSERT INTO app.plan_notice (workspace_id, about) VALUES ('w1', 'ai')")).rejects.toThrow(/duplicate key/);
  });
});

describe("edge cases", () => {
  it("a comp is over at the moment it ends, though the row still says Team", async () => {
    await plan({ comped_until: NOW });
    expect([await planAt(new Date(NOW.getTime() - 1)), await planAt(NOW)]).toEqual(["team", "free"]);
  });

  it("works out history at the 90 days' edges, and from the latest of changes made at one moment", async () => {
    await change(daysAgo(90), "team", 365);
    // Exactly 90 days ago counts as the plan in force when the 90 days began.
    expect(await historyDays(NOW)).toBe(365);
    await change(daysAgo(90), "free", 7);
    expect(await historyDays(NOW)).toBe(7);
    // A change after `at` isn't counted, and one at `at` is.
    await change(daysAgo(-1), "business", 365);
    expect(await historyDays(NOW)).toBe(7);
    expect(await historyDays(daysAgo(-1))).toBe(365);
    // A bounce down and back up within the 90 days keeps the longer history throughout.
    await change(daysAgo(10), "starter", 30);
    await change(daysAgo(9), "free", 7);
    expect(await historyDays(NOW)).toBe(30);
  });

  it("drops plan notices when their person is no longer an owner or admin, and keeps them otherwise", async () => {
    await notice("ada");
    await notice("ben");
    await q("UPDATE app.workspace_member SET role = 'member' WHERE user_id = 'ben'");
    expect(await left()).toEqual(["ada-n"]);
    await q("UPDATE app.workspace_member SET role = 'admin' WHERE user_id = 'ada'");
    expect(await left()).toEqual(["ada-n"]);
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'ada'");
    expect(await left()).toEqual([]);
  });

  it("goes with its workspace: the plan, its log and its notices", async () => {
    await plan();
    await change(NOW, "team", 365);
    await q("INSERT INTO app.plan_notice (workspace_id, about) VALUES ('w1', 'storage')");
    await q("DELETE FROM app.workspace WHERE id = 'w1'");
    const counts = await q("SELECT (SELECT count(*) FROM app.workspace_plan)::int AS p, (SELECT count(*) FROM app.workspace_plan_change)::int AS c, (SELECT count(*) FROM app.plan_notice)::int AS n");
    expect(counts.rows).toEqual([{ p: 0, c: 0, n: 0 }]);
  });

  it("comps the workspaces of a database from before it as Team for 12 months, logged, keeping their versions", async () => {
    const old = await testDatabase(undefined, { migrated: false });
    try {
      await migrate(old.pool, readMigrations().filter((m) => m.id < "0035"));
      await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
      await old.pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Kept')");
      await old.pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('p1', '\\x0000')");
      await old.pool.query("INSERT INTO page_bodies.page_history (page_id, snapshot, kind, expires_at) VALUES ('p1', '\\x0000', 'edits', now() - interval '1 day')");
      expect(await migrate(old.pool, readMigrations().filter((m) => m.id < "0036"))).toEqual(["0035_plans"]);
      const plans = await old.pool.query("SELECT workspace_id, plan, source, comped_until BETWEEN now() + interval '12 months' - interval '1 hour' AND now() + interval '12 months' AS year FROM app.workspace_plan ORDER BY workspace_id");
      expect(plans.rows).toEqual([
        { workspace_id: "w1", plan: "team", source: "comped", year: true },
        { workspace_id: "w2", plan: "team", source: "comped", year: true },
      ]);
      const log = await old.pool.query("SELECT workspace_id, plan, history_days, made_by FROM app.workspace_plan_change ORDER BY workspace_id");
      expect(log.rows).toEqual([
        { workspace_id: "w1", plan: "team", history_days: 365, made_by: "migration" },
        { workspace_id: "w2", plan: "team", history_days: 365, made_by: "migration" },
      ]);
      // A version past its old stamped expiry is still there: the prune decides by the plan now.
      expect((await old.pool.query("SELECT count(*)::int AS n FROM page_bodies.page_history")).rows).toEqual([{ n: 1 }]);
      // A workspace made after the migration has no row, so it's on Free.
      await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w3', 'Three')");
      expect((await old.pool.query("SELECT app.workspace_plan_at('w3', now()) AS p")).rows).toEqual([{ p: "free" }]);
    } finally {
      await old.drop();
    }
  }, 60_000);
});

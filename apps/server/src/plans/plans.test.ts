import { testDatabase } from "@workspace/db/testing";
import { PLAN_LIMITS, type PlanId } from "@workspace/schema/plans";
import { pruneHistory } from "@workspace/sync/history";
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import { AccountError, redeem, startRedemption } from "../accounts.ts";
import { runAdmin } from "../admin/admin.ts";
import { readSettings, unavailable } from "../ai/settings.ts";
import type { AiConfig } from "../config.ts";
import { createInvite } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { applyUpload, type Result } from "../upload/apply.ts";
import { parseUpload } from "../upload/parse.ts";
import {
  addMonths,
  checkSeat,
  endComps,
  historyDays,
  historyMail,
  memberCount,
  historyDrops,
  noticeExcerpt,
  overLimits,
  planNotices,
  planOf,
  PlanError,
  seatRefusal,
  setPlan,
  storageQuota,
  usageOf,
  type WorkspacePlan,
} from "./plans.ts";
import { planView, registerPlan } from "./route.ts";

/**
 * Plans and their limits on the server (M7 PR 1; docs/design/m7-beta.md, "Plans and their limits"; decision 0088):
 * each limit at its edge, through the real ways in (invites, the upload queue, the nightly run), against Postgres.
 */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2027-01-10T12:00:00Z");
const days = (n: number, from = NOW) => new Date(from.getTime() + n * DAY);
const FREE_BYTES = 1_000;

let n = 0;
/** A workspace with an owner, on `plan` from `at` if one is given (comped, as the operator sets it). */
async function workspace(plan?: PlanId, at: Date = NOW): Promise<{ ws: string; owner: string }> {
  const ws = `w_p${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [ws, `Space ${n}`]);
  if (plan !== undefined) await setPlan(pool, ws, plan, { now: at, ...(plan === "free" ? {} : { compedUntil: days(1000, at) }) });
  const owner = await person();
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [ws, owner]);
  return { ws, owner };
}
let people = 0;
async function person(): Promise<string> {
  const id = `u_p${++people}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [id]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $1)", [id]);
  return id;
}
async function add(ws: string, role: string, count = 1): Promise<string[]> {
  const made: string[] = [];
  for (let i = 0; i < count; i++) {
    const id = await person();
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, id, role]);
    made.push(id);
  }
  return made;
}
/** Joins a new person through an invite, as the API does. */
async function join(ws: string, role: "owner" | "admin" | "member" | "guest" = "member"): Promise<string> {
  const id = await person();
  const invite = await createInvite(pool, ws, { role });
  const { secret } = await startRedemption(pool, invite.secret);
  await redeem(pool, secret, id);
  return id;
}
const refusal = async (work: Promise<unknown>): Promise<Error> => {
  try {
    await work;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a refusal");
};
let ops = 0;
async function upload(actor: string, op: "PATCH" | "DELETE", id: string, data?: Record<string, unknown>): Promise<Result> {
  const metadata = JSON.stringify({ opId: `plan_${++ops}`, createdAt: Date.now() });
  const parsed = parseUpload({ installId: "plans-test", ops: [{ op, table: "workspace_member", id, ...(data === undefined ? {} : { data }), metadata }] });
  return (await applyUpload(pool, actor, parsed)).results[0]!;
}
async function page(ws: string, owner: string): Promise<string> {
  const id = `p_${ws}_${++n}`;
  await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, created_by) VALUES ($1, $2, 'Page', 'a', $3)", [id, ws, owner]);
  await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, '\\x0000')", [id]);
  return id;
}
async function version(pageId: string, takenAt: Date): Promise<void> {
  await pool.query("INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, kind) VALUES ($1, $2, '\\x0000', 'edits')", [pageId, takenAt]);
}
const versions = async (pageId: string) => (await pool.query("SELECT 1 FROM page_bodies.page_history WHERE page_id = $1", [pageId])).rowCount;
const notices = async (ws: string) =>
  (await pool.query<{ user_id: string; excerpt: string }>("SELECT user_id, excerpt FROM app.notification WHERE workspace_id = $1 AND kind = 'plan' ORDER BY created_at, user_id", [ws])).rows;
const prune = async (pageId: string, at: Date) => {
  const ws = (await pool.query<{ workspace_id: string }>("SELECT workspace_id FROM app.page WHERE id = $1", [pageId])).rows[0]!.workspace_id;
  await pruneHistory(pool, at);
  return { left: await versions(pageId), days: await historyDays(pool, ws, at) };
};
const CONFIG = { managedKey: "k", keyKey: null, standin: false } as unknown as AiConfig;

describe("positive", () => {
  it("puts a workspace with no plan on Free, and the operator's comp on its plan for 12 months", async () => {
    const { ws } = await workspace();
    expect(await planOf(pool, ws, NOW)).toMatchObject({ plan: "free", source: "free", compedUntil: null, limits: PLAN_LIMITS.free });
    const set = await setPlan(pool, ws, "team", { now: NOW });
    expect(set).toMatchObject({ plan: "team", source: "comped", compedUntil: new Date("2028-01-10T12:00:00Z") });
    expect(await planOf(pool, ws, NOW)).toEqual(set);
    const log = await pool.query("SELECT plan, source, history_days, made_by, at FROM app.workspace_plan_change WHERE workspace_id = $1", [ws]);
    expect(log.rows).toEqual([{ plan: "team", source: "comped", history_days: 365, made_by: "operator", at: NOW }]);
  });

  it("lets a third member into Free through an invite and refuses the fourth, naming the plan and its cap", async () => {
    const { ws } = await workspace();
    await join(ws);
    await join(ws);
    expect(await memberCount(pool, ws)).toBe(3);
    const refused = await refusal(join(ws));
    expect(refused).toBeInstanceOf(AccountError);
    expect((refused as AccountError).status).toBe(409);
    expect(refused.message).toMatch(/Free, which allows 3 members, and it has 3/);
    expect(await memberCount(pool, ws)).toBe(3);
  });

  it("lets the tenth member into Starter and refuses the eleventh", async () => {
    const { ws } = await workspace("starter");
    await add(ws, "member", 8);
    await join(ws, "admin");
    expect(await memberCount(pool, ws)).toBe(10);
    expect((await refusal(join(ws))).message).toMatch(/Starter, which allows 10 members/);
  });

  it("never counts guests: they join a full workspace and leave every seat as it was", async () => {
    const { ws } = await workspace();
    await add(ws, "member", 2);
    await join(ws, "guest");
    await join(ws, "guest");
    expect(await memberCount(pool, ws)).toBe(3);
    expect(await usageOf(pool, ws)).toMatchObject({ members: 3, guests: 2 });
  });

  it("refuses a guest made a member into a full workspace through the upload queue, and lets one in when a seat is free", async () => {
    const { ws, owner } = await workspace();
    const [member] = await add(ws, "member");
    const [guest] = await add(ws, "guest");
    await add(ws, "member");
    const full = await upload(owner, "PATCH", `${guest}:${ws}`, { role: "member" });
    expect(full).toMatchObject({ status: "rejected:too_large" });
    expect((full as { reason: string }).reason).toMatch(/Free, which allows 3 members/);
    expect(await upload(owner, "DELETE", `${member}:${ws}`)).toMatchObject({ status: "applied" });
    expect(await upload(owner, "PATCH", `${guest}:${ws}`, { role: "member" })).toMatchObject({ status: "applied" });
    expect(await memberCount(pool, ws)).toBe(3);
  });

  it("gives Team and Business no cap, and tells of Team's fair use above 100 members", async () => {
    const team = await workspace("team");
    await add(team.ws, "member", 100);
    await join(team.ws);
    expect(await memberCount(pool, team.ws)).toBe(102);
    expect(overLimits(await planOf(pool, team.ws, NOW), await usageOf(pool, team.ws), FREE_BYTES)).toEqual(["fair_use"]);
    const business = await workspace("business");
    await add(business.ws, "member", 101);
    expect(overLimits(await planOf(pool, business.ws, NOW), await usageOf(pool, business.ws), FREE_BYTES)).toEqual([]);
  });

  it("gives each plan its storage quota, Free's from the server's setting", async () => {
    const free = await workspace();
    const starter = await workspace("starter");
    const business = await workspace("business");
    expect(await storageQuota(pool, free.ws, FREE_BYTES, NOW)).toBe(FREE_BYTES);
    expect(await storageQuota(pool, starter.ws, FREE_BYTES, NOW)).toBe(50 * 1024 ** 3);
    expect(await storageQuota(pool, business.ws, FREE_BYTES, NOW)).toBe(1024 ** 4);
  });

  it("turns managed AI off on Free, and leaves a workspace's own key working there", async () => {
    const free = await workspace();
    const team = await workspace("team");
    const settings = await readSettings(pool, free.ws);
    expect(settings.managedAllowed).toBe(false);
    expect(unavailable(settings, CONFIG)).toBe("plan");
    expect(unavailable({ ...settings, mode: "endpoint" }, CONFIG)).toBeNull();
    expect((await readSettings(pool, team.ws)).managedAllowed).toBe(true);
    expect(unavailable(await readSettings(pool, team.ws), CONFIG)).toBeNull();
  });

  it("lengthens history at once on an upgrade, versions already saved included", async () => {
    const { ws, owner } = await workspace(undefined);
    const p = await page(ws, owner);
    await version(p, days(-20));
    expect(await historyDays(pool, ws, NOW)).toBe(7);
    await setPlan(pool, ws, "starter", { now: NOW });
    expect(await prune(p, NOW)).toEqual({ left: 1, days: 30 });
  });

  it("holds older versions 90 days after a downgrade, tells owners on day 76, and deletes them on day 91", async () => {
    const start = days(-400);
    const { ws, owner } = await workspace("team", start);
    const [admin] = await add(ws, "admin");
    await add(ws, "member");
    const p = await page(ws, owner);
    await version(p, days(-200));
    // One kept on day 88, which the new plan's seven days still cover on day 91.
    await version(p, days(88));
    await setPlan(pool, ws, "free", { now: NOW });
    expect(await prune(p, days(89))).toEqual({ left: 2, days: 365 });
    // The downgrade stopped managed AI: told at once, and only once.
    expect(await planNotices(pool, { workspaceId: ws, now: NOW, freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 1 });
    // Day 75: the drop is 15 days off, past the notice's 14.
    expect(await planNotices(pool, { workspaceId: ws, now: days(75), freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 0 });
    const mail = memoryTransport();
    expect(await planNotices(pool, { workspaceId: ws, now: days(76), freeStorageBytes: FREE_BYTES, mail, publicUrl: "https://app.test" })).toEqual({ told: 1, cleared: 0, mailed: 1, failed: 0 });
    const goes = "2027-04-10";
    expect((await notices(ws)).filter((x) => x.excerpt.startsWith("history:"))).toEqual([
      { user_id: owner, excerpt: `history:${goes}:7` },
      { user_id: admin, excerpt: `history:${goes}:7` },
    ].sort((a, b) => String(a.user_id).localeCompare(String(b.user_id))));
    expect(mail.sent).toHaveLength(1);
    expect(mail.sent[0]).toMatchObject({ to: `${owner}@example.test`, subject: `Space ${ws.slice(3)}: older page history goes on ${goes}` });
    expect(mail.sent[0]!.text).toContain("https://app.test/plan");
    expect(await prune(p, days(91))).toEqual({ left: 1, days: 7 });
  });

  it("records an ended comp at the moment it ended, and holds history from then", async () => {
    const { ws, owner } = await workspace();
    await setPlan(pool, ws, "team", { now: days(-30), compedUntil: days(-2) });
    expect((await planOf(pool, ws, NOW)).plan).toBe("free");
    expect(await endComps(pool, NOW)).toBeGreaterThanOrEqual(1);
    expect(await endComps(pool, NOW)).toBe(0);
    expect((await pool.query("SELECT plan, source, comped_until FROM app.workspace_plan WHERE workspace_id = $1", [ws])).rows).toEqual([{ plan: "free", source: "free", comped_until: null }]);
    const log = await pool.query("SELECT plan, made_by, at FROM app.workspace_plan_change WHERE workspace_id = $1 ORDER BY id", [ws]);
    expect(log.rows.at(-1)).toEqual({ plan: "free", made_by: "comp_end", at: days(-2) });
    const p = await page(ws, owner);
    await version(p, days(-100));
    expect(await prune(p, days(87))).toEqual({ left: 1, days: 365 });
    expect(await prune(p, days(89))).toEqual({ left: 0, days: 7 });
  });

  it("tells owners and admins once of each limit passed, and again after the workspace was back within it", async () => {
    const { ws, owner } = await workspace("starter", days(-10));
    const [admin] = await add(ws, "admin");
    const members = await add(ws, "member", 3);
    await add(ws, "guest", 2);
    await setPlan(pool, ws, "free", { now: NOW });
    const run = () => planNotices(pool, { workspaceId: ws, now: NOW, freeStorageBytes: FREE_BYTES });
    expect(await run()).toEqual({ told: 2, cleared: 0, mailed: 0, failed: 0 });
    expect((await notices(ws)).map((x) => x.excerpt).sort()).toEqual(["ai:free", "ai:free", "members:5:3", "members:5:3"]);
    expect(new Set((await notices(ws)).map((x) => x.user_id))).toEqual(new Set([owner, admin]));
    expect(await run()).toEqual({ told: 0, cleared: 0, mailed: 0, failed: 0 });
    // Back within the cap, and over it again.
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = ANY($1)", [members.slice(0, 2)]);
    expect(await run()).toEqual({ told: 0, cleared: 1, mailed: 0, failed: 0 });
    await pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE user_id = ANY($1)", [members.slice(0, 2)]);
    expect(await run()).toMatchObject({ told: 1 });
  });

  it("shows owners and admins the plan, what it allows and what the workspace uses", async () => {
    const { ws } = await workspace("starter");
    await add(ws, "member", 2);
    await add(ws, "guest");
    expect(await planView(pool, ws, FREE_BYTES, NOW)).toEqual({
      plan: "starter",
      name: "Starter",
      source: "comped",
      compedUntil: days(1000).toISOString(),
      limits: { memberCap: 10, fairUseMembers: null, storageBytes: 50 * 1024 ** 3, historyDays: 30, managedAi: true },
      usage: { members: 3, guests: 1, storageBytes: 0, removedBytes: 0 },
      seatsLeft: 7,
      historyKeptDays: 30,
      over: [],
      billing: {
        enabled: false,
        canManage: false,
        status: null,
        periodEnd: null,
        cancelAtPeriodEnd: false,
        hasCustomer: false,
        live: false,
        offers: [
          { plan: "starter", name: "Starter", monthlyCents: 3900 },
          { plan: "team", name: "Team", monthlyCents: 9900 },
        ],
        ai: { billed: false, monthMicros: 0, unbilledMicros: 0 },
      },
    });
    // Billing on: owners may manage, admins see it without buttons.
    expect((await planView(pool, ws, FREE_BYTES, NOW, { enabled: true, owner: true })).billing).toMatchObject({ enabled: true, canManage: true });
    expect((await planView(pool, ws, FREE_BYTES, NOW, { enabled: true, owner: false })).billing).toMatchObject({ enabled: true, canManage: false });
  });

  it("tells owners and admins, and emails owners, two weeks before a comp ends, once for each end (M7 PR 2)", async () => {
    const { ws, owner } = await workspace();
    await setPlan(pool, ws, "team", { now: NOW, compedUntil: days(14) });
    const mail = memoryTransport();
    const run = await planNotices(pool, { now: NOW, freeStorageBytes: FREE_BYTES, mail, publicUrl: "https://app.test", workspaceId: ws });
    expect(run).toMatchObject({ told: 1, mailed: 1 });
    expect(mail.sent.map((m) => [m.to, m.subject])).toEqual([[`${owner}@example.test`, `Space ${n}: the free Team plan ends after ${days(14).toISOString().slice(0, 10)}`]]);
    expect(mail.sent[0]!.text).toContain("https://app.test/plan");
    const excerpts = async () => (await pool.query("SELECT excerpt FROM app.notification WHERE workspace_id = $1 AND kind = 'plan'", [ws])).rows.map((r) => r.excerpt as string);
    // The last free day: the comp ends at noon on it.
    expect(await excerpts()).toEqual([`comp_end:${days(14).toISOString().slice(0, 10)}:team`]);
    // Again: nothing more. Extended to a new end, and near it again: told again.
    expect((await planNotices(pool, { now: NOW, freeStorageBytes: FREE_BYTES, mail, workspaceId: ws })).told).toBe(0);
    await setPlan(pool, ws, "team", { now: NOW, compedUntil: days(30) });
    expect((await planNotices(pool, { now: days(20), freeStorageBytes: FREE_BYTES, mail, workspaceId: ws })).told).toBe(1);
    expect(await excerpts()).toHaveLength(2);
  });

  it("sets and shows a plan from the operator's command, telling of limits passed at once", async () => {
    const { ws } = await workspace("starter", days(-1));
    await add(ws, "member", 4);
    const lines: string[] = [];
    expect(await runAdmin(["plan", ws], pool, "https://app.test", (l) => lines.push(l), FREE_BYTES)).toBe(0);
    expect(await runAdmin(["plan", ws, "free"], pool, "https://app.test", (l) => lines.push(l), FREE_BYTES)).toBe(0);
    expect(await runAdmin(["plan", ws, "team", "--comped-until", "2030-02-03"], pool, "https://app.test", (l) => lines.push(l), FREE_BYTES)).toBe(0);
    expect(await runAdmin(["plan", ws, "starter"], pool, "https://app.test", (l) => lines.push(l))).toBe(0);
    expect(lines[0]).toMatch(new RegExp(`^${ws}: Starter, comped until \\d{4}-\\d{2}-\\d{2}$`));
    expect(lines.slice(1, 3)).toEqual([`${ws}: Free`, "told owners and admins of 2 limits it's over"]);
    expect(lines[3]).toBe(`${ws}: Team, comped until 2030-02-03`);
    expect(lines[4]).toMatch(new RegExp(`^${ws}: Starter, comped until \\d{4}-\\d{2}-\\d{2} \\(12 months\\)$`));
  });
});

describe("negative", () => {
  it("refuses to set a plan for a workspace that doesn't exist, a comp that has ended, or a comped Free", async () => {
    await expect(setPlan(pool, "w_nowhere", "team")).rejects.toThrow(PlanError);
    const { ws } = await workspace();
    await expect(setPlan(pool, ws, "team", { now: NOW, compedUntil: NOW })).rejects.toThrow("a comp must end in the future");
    await expect(setPlan(pool, ws, "free", { compedUntil: days(10) })).rejects.toThrow("Free isn't comped");
    expect((await pool.query("SELECT 1 FROM app.workspace_plan_change WHERE workspace_id = $1", [ws])).rowCount).toBe(0);
  });

  it("leaves a workspace that pays through Stripe to Stripe", async () => {
    const { ws } = await workspace();
    for (const status of ["active", "trialing", "past_due"]) {
      await pool.query(
        "INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status, subscription_id) VALUES ($1, 'team', 'stripe', $2, 'sub_1') ON CONFLICT (workspace_id) DO UPDATE SET stripe_status = $2",
        [ws, status],
      );
      await expect(setPlan(pool, ws, "free"), status).rejects.toThrow("pays through Stripe");
      expect((await planOf(pool, ws)).source).toBe("stripe");
    }
  });

  it("refuses a Stripe row without its subscription, and a comp or Free row with one (M7 PR 2)", async () => {
    const { ws } = await workspace();
    await expect(pool.query("INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status) VALUES ($1, 'team', 'stripe', 'active')", [ws])).rejects.toThrow(/workspace_plan_subscription/);
    await expect(pool.query("INSERT INTO app.workspace_plan (workspace_id, plan, source, subscription_id) VALUES ($1, 'free', 'free', 'sub_1')", [ws])).rejects.toThrow(/workspace_plan_subscription/);
    await expect(pool.query("INSERT INTO app.workspace_plan (workspace_id, plan, source, cancel_at_period_end) VALUES ($1, 'free', 'free', true)", [ws])).rejects.toThrow(/workspace_plan_cancelling/);
  });

  it("refuses the database's own rules: an unknown plan, a comp without an end, a Free that isn't free", async () => {
    const { ws } = await workspace();
    const insert = (plan: string, source: string, until: Date | null) => pool.query("INSERT INTO app.workspace_plan (workspace_id, plan, source, comped_until) VALUES ($1, $2, $3, $4)", [ws, plan, source, until]);
    await expect(insert("gold", "comped", NOW)).rejects.toThrow(/check/);
    await expect(insert("team", "comped", null)).rejects.toThrow(/check/);
    await expect(insert("team", "free", null)).rejects.toThrow(/check/);
    await expect(insert("free", "stripe", null)).rejects.toThrow(/check/);
    await expect(pool.query("INSERT INTO app.plan_notice (workspace_id, about) VALUES ($1, 'history:soon')", [ws])).rejects.toThrow(/check/);
  });

  it("refuses the operator's mistakes with usage and says nothing changed", async () => {
    const { ws } = await workspace();
    const lines: string[] = [];
    const run = (...args: string[]) => runAdmin(["plan", ...args], pool, "https://app.test", (l) => lines.push(l), FREE_BYTES);
    expect(await run(ws, "gold")).toBe(2);
    expect(await run(ws, "team", "--comped-until", "2027-02-30")).toBe(2);
    expect(await run(ws, "team", "--comped-until")).toBe(2);
    expect(await run(ws, "--comped-until", "2030-01-01")).toBe(2);
    expect(await run(ws, "team", "free")).toBe(2);
    expect(await run("w_nowhere")).toBe(1);
    expect(await run("w_nowhere", "team")).toBe(1);
    expect(await run(ws, "free", "--comped-until", "2030-01-01")).toBe(1);
    expect(await runAdmin(["plan"], pool, "https://app.test", (l) => lines.push(l))).toBe(2);
    expect(lines).toContain("a plan is one of free, starter, team, business");
    expect(lines).toContain("--comped-until needs a date, YYYY-MM-DD");
    expect(lines).toContain("name the plan the comp is for");
    expect(lines).toContain("no workspace w_nowhere");
    expect((await planOf(pool, ws)).plan).toBe("free");
  });

  it("shows the plan to owners and admins only", async () => {
    const { ws } = await workspace();
    const app = Fastify();
    let role = "member";
    registerPlan(app, { pool, freeStorageBytes: FREE_BYTES, now: () => NOW, session: async () => ({ userId: "u", workspaceId: ws, role }) as never });
    expect((await app.inject({ method: "GET", url: "/api/plan" })).statusCode).toBe(403);
    role = "guest";
    expect((await app.inject({ method: "GET", url: "/api/plan" })).statusCode).toBe(403);
    role = "admin";
    const res = await app.inject({ method: "GET", url: "/api/plan" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toMatchObject({ plan: "free", seatsLeft: 2 });
    await app.close();
  });

  it("refuses a removed member brought back by an owner into a workspace filled meanwhile", async () => {
    const { ws, owner } = await workspace();
    const [gone] = await add(ws, "member");
    expect(await upload(owner, "DELETE", `${gone}:${ws}`)).toMatchObject({ status: "applied" });
    await join(ws);
    await join(ws);
    const back = await refusal(join(ws));
    expect(back.message).toMatch(/allows 3 members/);
    // An owner's upload naming the removed member is refused the same way, whatever the queue sends.
    const result = await upload(owner, "PATCH", `${gone}:${ws}`, { role: "admin" });
    expect(result.status).toMatch(/^rejected:/);
    expect(await memberCount(pool, ws)).toBe(3);
  });
});

describe("edge cases", () => {
  it("tells of a comp's end only within 14 days, and not when `admin plan` leaves history's notices to the nightly run", async () => {
    const { ws } = await workspace();
    await setPlan(pool, ws, "starter", { now: NOW, compedUntil: new Date(days(14).getTime() + 1) });
    expect((await planNotices(pool, { now: NOW, freeStorageBytes: FREE_BYTES, workspaceId: ws })).told).toBe(0);
    expect((await planNotices(pool, { now: new Date(NOW.getTime() + 1), freeStorageBytes: FREE_BYTES, workspaceId: ws, history: false })).told).toBe(0);
    expect((await planNotices(pool, { now: new Date(NOW.getTime() + 1), freeStorageBytes: FREE_BYTES, workspaceId: ws })).told).toBe(1);
  });

  it("comps a workspace whose subscription lapsed, clearing it, since only a live one is Stripe's to change (M7 PR 2)", async () => {
    const { ws } = await workspace();
    await pool.query("INSERT INTO app.workspace_plan (workspace_id, plan, source, stripe_status, subscription_id, cancel_at_period_end) VALUES ($1, 'free', 'stripe', 'canceled', 'sub_1', true)", [ws]);
    expect((await planOf(pool, ws, NOW)).plan).toBe("free");
    await setPlan(pool, ws, "team", { now: NOW });
    const { rows } = await pool.query("SELECT plan, source, stripe_status, subscription_id, cancel_at_period_end FROM app.workspace_plan WHERE workspace_id = $1", [ws]);
    expect(rows[0]).toEqual({ plan: "team", source: "comped", stripe_status: null, subscription_id: null, cancel_at_period_end: false });
  });

  it("tells of each drop in the next 14 days, not only the first: Team, Starter and Free five days apart", async () => {
    const start = days(-86);
    const { ws, owner } = await workspace("team", days(-200, start));
    await setPlan(pool, ws, "team", { now: start });
    await setPlan(pool, ws, "starter", { now: days(5, start) });
    await setPlan(pool, ws, "free", { now: days(10, start) });
    const p = await page(ws, owner);
    await version(p, days(-300));
    await version(p, days(-20));
    // Tonight is day 86: the drops are on days 95 (to 30 days) and 100 (to 7), both within 14 days.
    expect(await historyDrops(pool, ws, NOW, days(14))).toEqual([
      { at: days(9), keptDays: 30 },
      { at: days(14), keptDays: 7 },
    ]);
    const mail = memoryTransport();
    expect(await planNotices(pool, { workspaceId: ws, now: NOW, freeStorageBytes: FREE_BYTES, mail })).toMatchObject({ mailed: 2, failed: 0 });
    expect((await notices(ws)).map((x) => x.excerpt).filter((e) => e.startsWith("history:"))).toEqual(["history:2027-01-19:30", "history:2027-01-24:7"]);
    expect(await planNotices(pool, { workspaceId: ws, now: days(1), freeStorageBytes: FREE_BYTES, mail })).toMatchObject({ told: 0, mailed: 0 });
    expect(mail.sent).toHaveLength(2);
  });

  it("emails the other owners when one email fails, and tells the other workspaces when one fails", async () => {
    const start = days(-400);
    const one = await workspace("team", start);
    const [second] = await add(one.ws, "owner");
    const p = await page(one.ws, one.owner);
    await version(p, days(-200));
    await setPlan(pool, one.ws, "free", { now: days(-80) });
    const logged: string[] = [];
    const sent: string[] = [];
    const flaky = { send: async (m: { to: string }) => (m.to.startsWith(one.owner + "@") ? Promise.reject(new Error("mail down")) : void sent.push(m.to)) };
    const run = await planNotices(pool, { workspaceId: one.ws, now: NOW, freeStorageBytes: FREE_BYTES, mail: flaky as never, log: (m) => logged.push(m) });
    expect(run).toMatchObject({ mailed: 1, failed: 0 });
    expect(sent).toEqual([`${second}@example.test`]);
    expect(logged).toEqual([`server: emailing an owner of ${one.ws} about history failed`]);
    // A workspace whose check fails is logged, and the next one is still told.
    const broken = await workspace("starter", days(-5));
    const next = await workspace("starter", days(-5));
    await add(next.ws, "member", 3);
    for (const w of [broken, next]) await setPlan(pool, w.ws, "free", { now: NOW });
    const failing = {
      query: (text: string, values?: unknown[]) => (values?.[0] === broken.ws && text.includes("workspace_attachment_bytes") ? Promise.reject(new Error("disk")) : pool.query(text, values)),
      connect: () => pool.connect(),
    };
    logged.length = 0;
    const both = await planNotices(failing as never, { now: NOW, freeStorageBytes: FREE_BYTES, history: false, log: (m) => logged.push(m) });
    expect(both.failed).toBe(1);
    expect(logged).toEqual([`server: plan notices for ${broken.ws} failed`]);
    expect((await notices(next.ws)).map((x) => x.excerpt)).toContain("members:4:3");
  });

  it("tells nothing at exactly a cap or at exactly fair use, and does one over each", async () => {
    const free = await workspace("starter", days(-5));
    await add(free.ws, "member", 2);
    await setPlan(pool, free.ws, "free", { now: NOW });
    await pool.query("INSERT INTO app.ai_setting (workspace_id, ai_enabled) VALUES ($1, false) ON CONFLICT (workspace_id) DO UPDATE SET ai_enabled = false", [free.ws]);
    expect(overLimits(await planOf(pool, free.ws, NOW), await usageOf(pool, free.ws), FREE_BYTES)).toEqual([]);
    await add(free.ws, "member");
    expect(overLimits(await planOf(pool, free.ws, NOW), await usageOf(pool, free.ws), FREE_BYTES)).toEqual(["members"]);
    const team = await workspace("team");
    await add(team.ws, "member", 99);
    expect(overLimits(await planOf(pool, team.ws, NOW), await usageOf(pool, team.ws), FREE_BYTES)).toEqual([]);
    await add(team.ws, "member");
    expect(overLimits(await planOf(pool, team.ws, NOW), await usageOf(pool, team.ws), FREE_BYTES)).toEqual(["fair_use"]);
  });

  it("shows a new Free workspace's plan without saying AI stopped, and one that had AI that it did", async () => {
    const fresh = await workspace();
    expect((await planView(pool, fresh.ws, FREE_BYTES, NOW)).over).toEqual([]);
    const dropped = await workspace("team", days(-5));
    await setPlan(pool, dropped.ws, "free", { now: NOW });
    expect((await planView(pool, dropped.ws, FREE_BYTES, NOW)).over).toEqual(["ai"]);
  });

  it("leaves history notices to the nightly run after admin plan, which can email them", async () => {
    const { ws, owner } = await workspace("team", days(-400));
    const p = await page(ws, owner);
    await version(p, days(-200));
    await setPlan(pool, ws, "free", { now: days(-80) });
    expect(await planNotices(pool, { workspaceId: ws, now: NOW, freeStorageBytes: FREE_BYTES, history: false })).toMatchObject({ told: 1 });
    expect((await notices(ws)).map((x) => x.excerpt)).toEqual(["ai:free"]);
    const mail = memoryTransport();
    expect(await planNotices(pool, { workspaceId: ws, now: NOW, freeStorageBytes: FREE_BYTES, mail })).toMatchObject({ told: 1, mailed: 1 });
  });

  it("holds history in SQL as long as the plans module says", async () => {
    const { HISTORY_HOLD_DAYS } = await import("@workspace/schema/plans");
    const { ws } = await workspace("team", days(-1000));
    await setPlan(pool, ws, "free", { now: NOW });
    // Held up to the instant the 90 days end; the plan in force when they began is Free's from then.
    expect(await historyDays(pool, ws, new Date(days(HISTORY_HOLD_DAYS).getTime() - 1))).toBe(365);
    expect(await historyDays(pool, ws, days(HISTORY_HOLD_DAYS))).toBe(7);
  });

  it("lets exactly one of two invites taken at once have the last seat", async () => {
    const { ws } = await workspace();
    await add(ws, "member");
    const results = await Promise.allSettled([join(ws), join(ws), join(ws)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected").map((r) => (r as PromiseRejectedResult).reason)).toEqual([expect.any(AccountError), expect.any(AccountError)]);
    expect(await memberCount(pool, ws)).toBe(3);
  });

  it("needs no seat for a change among members, or for a member already in, in a full workspace", async () => {
    const { ws, owner } = await workspace();
    const [member] = await add(ws, "member");
    await add(ws, "member");
    expect(await upload(owner, "PATCH", `${member}:${ws}`, { role: "admin" })).toMatchObject({ status: "applied" });
    expect(await checkSeat(pool, ws, "member", "admin")).toBeNull();
    expect(await checkSeat(pool, ws, "guest", null)).toBeNull();
    expect(await checkSeat(pool, ws, "member", "guest")).toMatch(/allows 3/);
    // A current member who takes up another invite uses nothing, full or not.
    const invite = await createInvite(pool, ws, { role: "member" });
    const { secret } = await startRedemption(pool, invite.secret);
    expect(await redeem(pool, secret, member!)).toMatchObject({ role: "admin" });
  });

  it("deletes nothing when a plan bounces to Free and back within a day, as a webhook mistake would", async () => {
    const { ws, owner } = await workspace("team", days(-400));
    const p = await page(ws, owner);
    await version(p, days(-100));
    await setPlan(pool, ws, "free", { now: days(-1) });
    await setPlan(pool, ws, "team", { now: days(-0.5) });
    for (const at of [NOW, days(80), days(91), days(200)]) expect(await prune(p, at), at.toISOString()).toEqual({ left: 1, days: 365 });
    expect(await historyDrops(pool, ws, NOW, days(200))).toEqual([]);
    expect(await planNotices(pool, { workspaceId: ws, now: days(80), freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 0 });
  });

  it("keeps a version on its last day and deletes it the day after", async () => {
    const { ws, owner } = await workspace();
    const p = await page(ws, owner);
    await version(p, days(-7));
    expect(await prune(p, NOW)).toEqual({ left: 1, days: 7 });
    expect(await prune(p, days(1))).toEqual({ left: 0, days: 7 });
  });

  it("tells of no drop with no versions old enough to go, and nothing twice for the same drop", async () => {
    const { ws, owner } = await workspace("team", days(-400));
    const p = await page(ws, owner);
    await setPlan(pool, ws, "free", { now: NOW });
    expect(await historyDrops(pool, ws, days(76), days(90))).toEqual([]);
    // One taken after the drop's cutoff stays, so still none.
    await version(p, days(84));
    expect(await historyDrops(pool, ws, days(76), days(90))).toEqual([]);
    await version(p, days(-100));
    expect(await historyDrops(pool, ws, days(76), days(90))).toEqual([{ at: days(90), keptDays: 7 }]);
    await pool.query("INSERT INTO app.ai_setting (workspace_id, ai_enabled) VALUES ($1, false)", [ws]);
    expect(await planNotices(pool, { workspaceId: ws, now: days(76), freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 1 });
    expect(await planNotices(pool, { workspaceId: ws, now: days(77), freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 0 });
  });

  it("counts storage exactly at the quota as within it, and a byte over as over", async () => {
    const { ws, owner } = await workspace();
    const p = await page(ws, owner);
    const file = (size: number, hash: string) =>
      pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name, created_by) VALUES ($1, $2, $3, $4, $5, 'image/png', 'f.png', $6)", [
        `a_${hash.slice(0, 20)}`,
        ws,
        p,
        hash,
        size,
        owner,
      ]);
    await file(FREE_BYTES, "a".repeat(64));
    // AI off, so storage is the only limit in question.
    await pool.query("INSERT INTO app.ai_setting (workspace_id, ai_enabled) VALUES ($1, false)", [ws]);
    const plan = await planOf(pool, ws, NOW);
    expect(overLimits(plan, await usageOf(pool, ws), FREE_BYTES)).toEqual([]);
    await file(1, "b".repeat(64));
    expect(overLimits(plan, await usageOf(pool, ws), FREE_BYTES)).toEqual(["storage"]);
    expect(await planNotices(pool, { workspaceId: ws, now: NOW, freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 1 });
    expect((await notices(ws)).map((x) => x.excerpt)).toEqual(["storage:free"]);
  });

  it("tells a new Free workspace nothing about managed AI it never had, and one whose plan had it that it stopped", async () => {
    const fresh = await workspace();
    expect(await planNotices(pool, { workspaceId: fresh.ws, now: NOW, freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 0 });
    const was = await workspace("team", days(-5));
    await setPlan(pool, was.ws, "free", { now: NOW });
    expect(await planNotices(pool, { workspaceId: was.ws, now: NOW, freeStorageBytes: FREE_BYTES })).toMatchObject({ told: 1 });
    await pool.query("INSERT INTO app.ai_setting (workspace_id, ai_enabled) VALUES ($1, false)", [was.ws]);
    expect(await planNotices(pool, { workspaceId: was.ws, now: NOW, freeStorageBytes: FREE_BYTES })).toMatchObject({ cleared: 1 });
  });

  it("ends a comp exactly at its end, records it once, and leaves comps still running alone", async () => {
    const ending = await workspace();
    const running = await workspace();
    await setPlan(pool, ending.ws, "starter", { now: days(-10), compedUntil: NOW });
    await setPlan(pool, running.ws, "starter", { now: days(-10), compedUntil: new Date(NOW.getTime() + 1) });
    expect((await planOf(pool, ending.ws, new Date(NOW.getTime() - 1))).plan).toBe("starter");
    expect((await planOf(pool, ending.ws, NOW)).plan).toBe("free");
    const ends = async () => (await pool.query("SELECT workspace_id FROM app.workspace_plan_change WHERE made_by = 'comp_end' AND workspace_id = ANY($1)", [[ending.ws, running.ws]])).rows;
    expect(await endComps(pool, NOW)).toBeGreaterThanOrEqual(1);
    expect(await endComps(pool, NOW)).toBe(0);
    expect(await ends()).toEqual([{ workspace_id: ending.ws }]);
    expect((await planOf(pool, running.ws, NOW)).plan).toBe("starter");
  });

  it("adds calendar months within the month they land in, and words each notice", () => {
    expect(addMonths(new Date("2027-01-31T10:00:00Z"), 1)).toEqual(new Date("2027-02-28T10:00:00Z"));
    expect(addMonths(new Date("2028-01-31T10:00:00Z"), 1)).toEqual(new Date("2028-02-29T10:00:00Z"));
    expect(addMonths(new Date("2027-12-15T00:00:00Z"), 12)).toEqual(new Date("2028-12-15T00:00:00Z"));
    const free: WorkspacePlan = { plan: "free", source: "free", compedUntil: null, limits: PLAN_LIMITS.free, stripeStatus: null };
    const team: WorkspacePlan = { plan: "team", source: "comped", compedUntil: NOW, limits: PLAN_LIMITS.team, stripeStatus: null };
    const usage = { members: 104, guests: 0, storageBytes: 0, removedBytes: 0, managedAi: true };
    expect(noticeExcerpt("members", free, usage)).toBe("members:104:3");
    expect(noticeExcerpt("fair_use", team, usage)).toBe("fair_use:104:100");
    expect(noticeExcerpt("members", free)).toBe("members:0:3");
    expect(noticeExcerpt("ai", free)).toBe("ai:free");
    expect(noticeExcerpt({ at: new Date("2027-04-10T23:59:00Z"), keptDays: 7 }, free)).toBe("history:2027-04-10:7");
    expect(seatRefusal(team, 10_000)).toBeNull();
    expect(seatRefusal(free, 2)).toBeNull();
    expect(historyMail("o@x.test", "Ünïcode 🚀", { at: NOW, keptDays: 7 }, "").subject).toBe("Ünïcode 🚀: older page history goes on 2027-01-10");
  });

  it("holds history after a drop even when the workspace has no versions, and keeps Free's days before any change", async () => {
    const { ws } = await workspace();
    expect(await historyDays(pool, ws, days(-1000))).toBe(7);
    expect(await historyDrops(pool, ws, NOW, days(14))).toEqual([]);
    const view = await planView(pool, ws, FREE_BYTES, NOW);
    expect(view).toMatchObject({ plan: "free", seatsLeft: 2, historyKeptDays: 7, compedUntil: null });
  });
});

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test, type Page } from "@playwright/test";
import pg from "pg";
import { newContext, newEmail, signInWithCode, join } from "../e2e/helpers.ts";
import { E2E_DATABASE_URL } from "../e2e/stack.ts";

/**
 * Decision 0006's browser measurement, again on the real stack (M2 PR 14d): PR 1 measured `@powersync/web` on a spike
 * page; this measures the app, with its own sync streams, rows and sidebar, against a workspace of 10,000 pages (100
 * top-level pages, each holding 99). Each run is a new member joining from a fresh browser, as a device would. Times
 * are taken in Node, from the action to the moment the page or Postgres shows its result; the page is polled on
 * animation frames, Postgres every 5 ms.
 */

const PAGES = 10_000;
const TOP = 100;
const RUNS = Number(process.env["BENCH_RUNS"] ?? 6);
const root = new URL("../../../", import.meta.url).pathname;
const env = { ...process.env, NODE_ENV: "development", DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321" };
const LINKS = 'nav[aria-label="Pages"] li > .row > a';

async function sql<T = unknown>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

/** Milliseconds until `done` holds, polling Postgres every 5 ms. */
async function untilDb(done: () => Promise<boolean>, started: number, limitMs = 120_000): Promise<number> {
  for (;;) {
    if (await done()) return Date.now() - started;
    if (Date.now() - started > limitMs) throw new Error("timed out waiting for Postgres");
    await new Promise((r) => setTimeout(r, 5));
  }
}
const links = (page: Page, n: number, limitMs = 300_000) =>
  page.waitForFunction(([selector, count]) => document.querySelectorAll(selector as string).length === count, [LINKS, n] as const, { polling: "raf", timeout: limitMs });
const linkNamed = (page: Page, title: string) =>
  page.waitForFunction(([selector, t]) => [...document.querySelectorAll(selector as string)].some((a) => a.textContent === t), [LINKS, title] as const, { polling: "raf", timeout: 120_000 });

type Run = Record<string, number>;
const results: Record<string, Run[]> = {};

test("10,000 pages on the real stack", async ({ browser, browserName }, info) => {
  const config = info.project.name;
  const workspaceId = `w_bench_${randomBytes(4).toString("hex")}`;
  const out = execFileSync("node", ["src/admin/bin.ts", "invite", workspaceId, "Bench", "Studio", "--uses", String(RUNS + 2), "--role", "member"], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  // Each run joins as a new member, and Free has three.
  execFileSync("node", ["src/admin/bin.ts", "plan", workspaceId, "team"], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  const invite = new URL(/link:\s+(\S+)/.exec(out)![1]!);
  // The pages, as the server would hold them: top-level pages first, then those inside them.
  await sql(
    `INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key)
     SELECT 'pb_' || $1 || '_' || lpad(t::text, 3, '0'), $1, NULL, 'Area ' || lpad(t::text, 3, '0'), 'a' || lpad(t::text, 3, '0') FROM generate_series(1, $2::int) t`,
    [workspaceId, TOP],
  );
  await sql(
    `INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key)
     SELECT 'pb_' || $1 || '_' || lpad(t::text, 3, '0') || '_' || lpad(c::text, 2, '0'), $1, 'pb_' || $1 || '_' || lpad(t::text, 3, '0'),
            'Page ' || lpad(t::text, 3, '0') || '.' || lpad(c::text, 2, '0'), 'a' || lpad(c::text, 2, '0')
     FROM generate_series(1, $2::int) t, generate_series(1, $3::int) c`,
    [workspaceId, TOP, PAGES / TOP - 1],
  );
  const runs: Run[] = [];
  for (let i = 0; i < RUNS; i++) {
    const context = await newContext(browser);
    const page = await context.newPage();
    if (config === "chromium-4x") await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const email = newEmail(`bench${i}`);
    await page.goto(invite.pathname + invite.hash);
    await signInWithCode(page, email);
    await page.getByLabel("Your name").fill(`Bench ${i}`);
    const run: Run = {};

    // 1. Joining, until the sidebar lists every page: the account, PowerSync's first sync of 10,000 rows into the
    //    device's SQLite, and the sidebar drawn from it.
    let t = Date.now();
    await join(page);
    await links(page, PAGES);
    run["join to 10,000 pages listed"] = Date.now() - t;

    // 2. A rename: on screen, and in Postgres through the upload queue.
    const target = `pb_${workspaceId}_001_01`;
    await page.locator(`${LINKS}[href$="${target}"]`).click();
    await page.getByLabel("Page title").waitFor();
    const title = `Renamed ${i}`;
    await page.getByLabel("Page title").fill(title);
    t = Date.now();
    await page.getByLabel("Page title").press("Enter");
    await linkNamed(page, title);
    run["rename on screen"] = Date.now() - t;
    run["rename in Postgres"] = await untilDb(async () => (await sql<{ title: string }>("SELECT title FROM app.page WHERE id = $1", [target]))[0]?.title === title, t);

    // 3. An edit made on the server, until the sidebar shows it.
    const other = `pb_${workspaceId}_100_99`;
    const fromServer = `From the server ${i}`;
    t = Date.now();
    await sql("UPDATE app.page SET title = $2, updated_at = now() WHERE id = $1", [other, fromServer]);
    await linkNamed(page, fromServer);
    run["server edit on screen"] = Date.now() - t;

    // 4. Opening the app again on the same device: the sidebar from the local copy.
    const again = await context.newPage();
    t = Date.now();
    await again.goto("/");
    await links(again, PAGES);
    run["reopen, 10,000 pages listed"] = Date.now() - t;
    await again.close();
    // Offline, which needs the app's service worker; Playwright's WebKit doesn't run them.
    if (browserName === "chromium") {
      await context.setOffline(true);
      const offline = await context.newPage();
      t = Date.now();
      await offline.goto("/");
      await links(offline, PAGES);
      run["reopen offline, 10,000 pages listed"] = Date.now() - t;
      await offline.close();
      await context.setOffline(false);
    }

    // 5. Removal, until the device has dropped every row. Written as the server's removal writes it to the member's
    //    row; the device learns of it from PowerSync, as from any removal.
    const user = (await sql<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email]))[0]!.id;
    t = Date.now();
    await sql("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [workspaceId, user]);
    await links(page, 0);
    run["removal to 0 pages listed"] = Date.now() - t;

    await context.close();
    runs.push(run);
    console.log(config, i, JSON.stringify(run));
  }
  // The first run warms the caches and isn't counted.
  results[config] = runs.slice(1);
  const ms = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]!;
  for (const key of Object.keys(runs[0]!)) {
    const xs = results[config]!.map((r) => r[key]!).filter((x) => x !== undefined);
    if (xs.length > 0) console.log(`RESULT ${config} | ${key} | ${ms(xs, 0.5)} / ${ms(xs, 0.95)}`);
  }
});

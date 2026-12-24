import { expect, test, type Browser, type Page } from "@playwright/test";
import pg from "pg";
import { closeContexts, join, newContext, newWorkspace, signIn, signInWithCode } from "./helpers.ts";
import { E2E_DATABASE_URL, E2E_MAIL_LIMIT, E2E_OPERATOR } from "./stack.ts";

/** How email is going, told to whoever runs the server (decision 0139): from the server's settings to the screen. */
test.afterEach(closeContexts);
// One after another, whatever the run's setting: they share the server's counts.
test.describe.configure({ mode: "default" });

async function query<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}
const codes = async () => (await query<{ n: number }>("SELECT coalesce(sum(sent), 0)::int AS n FROM meta.mail_count WHERE kind = 'code'"))[0]!.n;
/** Emails sent some days ago, as many as `share` of the limit, instead of what this test wrote before. */
const sentBefore = (share: number) => query("INSERT INTO meta.mail_count (day, kind, sent) VALUES (current_date - 5, 'other', $1) ON CONFLICT (day, kind) DO UPDATE SET sent = EXCLUDED.sent", [E2E_MAIL_LIMIT * share]);
/** Signs the operator in and joins a workspace: the account is new the first time only, and joins without being asked after that. */
async function operator(browser: Browser): Promise<Page> {
  const page = await (await newContext(browser)).newPage();
  await page.goto(newWorkspace().invite);
  await signInWithCode(page, E2E_OPERATOR);
  const pages = page.getByRole("navigation", { name: "Pages" });
  const button = page.getByRole("button", { name: "Join" });
  await expect(async () => expect((await pages.count()) + (await button.count())).toBeGreaterThan(0)).toPass({ timeout: 30_000 });
  if ((await button.count()) > 0) {
    await page.getByLabel("Your name").fill("Olu");
    await join(page);
  }
  await pages.waitFor({ state: "attached" });
  return page;
}
const notice = (page: Page) => page.getByRole("region", { name: "Email from this server" });

test.describe("positive", () => {
  test("whoever runs the server sees the limit coming near, over their page, until they dismiss it", async ({ browser }) => {
    await sentBefore(0.75);
    const before = await codes();
    const page = await operator(browser);
    // The server's own sending is what is counted: their code was one.
    expect(await codes()).toBeGreaterThan(before);
    await expect(notice(page)).toContainText("of a limit of 100,000");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
    await notice(page).getByRole("button", { name: "Dismiss" }).click();
    await expect(notice(page)).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("main")).toBeVisible();
    await expect(notice(page)).toHaveCount(0);
  });
});

test.describe("negative", () => {
  test("nobody else is told, not even a workspace's owner", async ({ browser }) => {
    await sentBefore(0.75);
    const { page } = await signIn(browser, newWorkspace(false, "E2E Studio", "owner").invite, "Ann");
    const account = (await (await page.request.get("/api/account")).json()) as object;
    expect(account).toHaveProperty("user");
    expect(account).not.toHaveProperty("mail");
    await expect(notice(page)).toHaveCount(0);
  });
});

test.describe("edge cases", () => {
  test("the operator is told nothing while there's room, and of a limit near once there isn't", async ({ browser }) => {
    await sentBefore(0);
    const page = await operator(browser);
    const mail = ((await (await page.request.get("/api/account")).json()) as { mail: { used: { level: string | null; limit: number } } }).mail;
    expect(mail.used).toMatchObject({ level: null, limit: E2E_MAIL_LIMIT });
    await expect(notice(page)).toHaveCount(0);
    await sentBefore(0.75);
    await page.reload();
    await expect(notice(page)).toBeVisible();
  });
});

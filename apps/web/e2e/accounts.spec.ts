import { expect, test } from "@playwright/test";
import { closeContexts, codeFor, codesSent, join, needsAnotherLoad, newContext, newEmail, newPage, newWorkspace, signIn, signInWithCode, signOut } from "./helpers.ts";

/**
 * Accounts in real browsers (M2 PR 5b): joining by invite with an emailed code, signing out and back in, a wrong code,
 * a used-up invite, and joining a second workspace while signed in. Codes come from apps/server's development mail file.
 */

test.afterEach(closeContexts);

test.describe("positive", () => {
  test("signs out and back in with a new code, and finds the same workspace and pages", async ({ browser }) => {
    needsAnotherLoad();
    const { invite } = newWorkspace();
    const { page, email } = await signIn(browser, invite, "Ada");
    const path = await newPage(page);
    await signOut(page);
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await signInWithCode(page, email);
    await expect(page.getByRole("navigation", { name: "Pages" })).toContainText("E2E Studio");
    await page.goto(path);
    await expect(page.getByLabel("Page title")).toBeVisible();
  });
});

test.describe("positive, sessions", () => {
  test("signs another browser out from This device: its open page stops at once, and it's back at sign-in (M7 PR 6b)", async ({ browser }) => {
    // Both browsers load a page again after the first (decision 0026).
    needsAnotherLoad();
    const { invite } = newWorkspace();
    const laptop = await signIn(browser, invite, "Ada");
    const path = await newPage(laptop.page);
    const phone = await newContext(browser);
    const other = await phone.newPage();
    await other.goto("/");
    await signInWithCode(other, laptop.email);
    await expect(other.getByRole("navigation", { name: "Pages" })).toContainText("E2E Studio");
    await other.goto(path);
    await expect(other.getByLabel("Page title")).toBeVisible();
    await laptop.page.goto("/device");
    const sessions = laptop.page.getByRole("region", { name: "Where you're signed in" });
    await expect(sessions.getByRole("listitem")).toHaveCount(2);
    await expect(sessions.getByRole("listitem").filter({ hasText: "(this browser)" })).toHaveCount(1);
    await sessions.getByRole("button", { name: /^Sign out / }).click();
    await expect(sessions.getByRole("status")).toHaveText(/ is signed out\.$/);
    await expect(sessions.getByRole("listitem")).toHaveCount(1);
    // apps/sync closed the other browser's page when its session ended, without waiting for its token to run out.
    await expect(other.getByText("Your session has ended. Sign in again to keep editing.")).toBeVisible({ timeout: 15_000 });
    await other.reload();
    await expect(other.getByRole("heading", { name: "Sign in" })).toBeVisible();
    // The laptop is still signed in.
    await laptop.page.goto(path);
    await expect(laptop.page.getByLabel("Page title")).toBeVisible();
  });
});

test.describe("negative", () => {
  test("refuses a wrong code, and a code request for an address with no account mails nothing", async ({ browser }) => {
    const { invite } = newWorkspace();
    const { email } = await signIn(browser, invite, "Ada");
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.goto("/");
    const stranger = newEmail("Mallory");
    await page.getByLabel("Email").fill(stranger);
    await page.getByRole("button", { name: "Send code" }).click();
    // The answer is the same as for an address with an account.
    await expect(page.getByLabel("Sign-in code")).toBeVisible();
    await page.getByLabel("Sign-in code").fill("12345678");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toHaveText("That code isn't right. Check the email and try again.");
    expect(codesSent(stranger)).toBe(0);
    // One digit off the code just mailed is refused too.
    await page.getByRole("button", { name: "Use a different address" }).click();
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: "Send code" }).click();
    const real = await codeFor(email, 1);
    await page.getByLabel("Sign-in code").fill(`${real.slice(0, 7)}${(Number(real[7]) + 1) % 10}`);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toHaveText("That code isn't right. Check the email and try again.");
  });

  test("explains an invite link that isn't valid", async ({ browser }) => {
    const context = await newContext(browser);
    const page = await context.newPage();
    await page.goto("/invite#not-a-real-invite-secret");
    await expect(page.getByRole("alert")).toHaveText("This invite link has expired or was already used. Ask for a new one.");
  });
});

test.describe("edge cases", () => {
  test("joins a second workspace while signed in, with no new code, and opens it", async ({ browser }) => {
    const first = newWorkspace(false, "First Studio");
    const second = newWorkspace(false, "Second Lab");
    const { page, email } = await signIn(browser, first.invite, "Ada");
    const sent = codesSent(email);
    await page.goto(second.invite);
    await expect(page.getByText(email)).toBeVisible();
    await expect(page.getByLabel("Your name")).toHaveCount(0);
    await join(page);
    await expect(page.getByRole("navigation", { name: "Pages" })).toContainText("Second Lab");
    expect(codesSent(email)).toBe(sent);
    // The workspace joined last opens again after a reload.
    await page.reload();
    await expect(page.getByRole("navigation", { name: "Pages" })).toContainText("Second Lab");
    expect(new URL(page.url()).hash).toBe("");
  });

  test("shows the licenses of the work by others in the app to someone who isn't signed in, and again with the app kept", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("link", { name: "Open-source licenses" }).click();
    // The database's worker is built on its own, and SQLite is inside a package's files.
    for (const name of ["react-dom", "yjs", "@powersync/web", "SQLite", "PowerSync SQLite core", "Unicode Character Database"]) await expect(page.locator("body")).toContainText(new RegExp(`^${name} (\\d|\\()`, "m"));
    // By now the service worker answers for the app: it must not put the app's page in the file's place.
    await page.goto("/");
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await page.goto("/licenses.txt");
    await expect(page.locator("body")).toContainText("Decklepad includes work by other people");
  });
});

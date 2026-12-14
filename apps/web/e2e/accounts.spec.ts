import { expect, test } from "@playwright/test";
import { closeContexts, codeFor, codesSent, needsAnotherLoad, newContext, newEmail, newPage, newWorkspace, signIn, signInWithCode, openSidebar } from "./helpers.ts";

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
    await (await openSidebar(page)).getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await signInWithCode(page, email);
    await expect(page.getByRole("navigation", { name: "Pages" })).toContainText("E2E Studio");
    await page.goto(path);
    await expect(page.getByLabel("Page title")).toBeVisible();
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
    await page.getByRole("button", { name: "Join" }).click();
    await expect(page.getByRole("navigation", { name: "Pages" })).toContainText("Second Lab");
    expect(codesSent(email)).toBe(sent);
    // The workspace joined last opens again after a reload.
    await page.reload();
    await expect(page.getByRole("navigation", { name: "Pages" })).toContainText("Second Lab");
    expect(new URL(page.url()).hash).toBe("");
  });
});

import { expect, test } from "@playwright/test";

/** The calculator in a real browser, built and served as it would be deployed. */

const totals = async (page: import("@playwright/test").Page) => [await page.getByTestId("current").textContent(), await page.getByTestId("ours").textContent(), await page.getByTestId("saving").textContent()];

test.describe("positive", () => {
  test("a link with a team's figures shows its bill against ours", async ({ page }) => {
    await page.goto("/pricing?members=25&seat=20");
    expect(await totals(page)).toEqual(["$500", "$99", "$401"]);
  });

  test("typing new figures updates the result", async ({ page }) => {
    await page.goto("/pricing?members=25&seat=20");
    await page.locator('input[name="members"]').fill("15");
    await page.locator('input[name="guests"]').fill("60");
    await page.locator('input[name="seat"]').fill("12");
    // Wait on a value that is wrong until all three inputs have changed.
    await expect(page.getByTestId("current")).toHaveText("$900");
    expect(await totals(page)).toEqual(["$900", "$99", "$801"]);
  });
});

test.describe("negative", () => {
  test("an unusable input shows a message and no result", async ({ page }) => {
    await page.goto("/pricing?members=0&seat=10");
    await expect(page.getByRole("alert").filter({ hasText: "Members must be" })).toBeVisible();
    await expect(page.getByTestId("current")).toHaveCount(0);
  });

  test("the page makes no request to any other host", async ({ page }) => {
    const elsewhere: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).host !== "localhost:4321") elsewhere.push(request.url());
    });
    await page.goto("/pricing?members=40&seat=15");
    await page.locator('input[name="seat"]').fill("9");
    await expect(page.getByTestId("current")).toHaveText("$360");
    expect(elsewhere).toEqual([]);
  });
});

test.describe("edge cases", () => {
  test("the largest team draws the chart to 500 members", async ({ page }) => {
    await page.goto("/pricing?members=500&guests=5000&seat=1000");
    await expect(page.getByRole("img")).toHaveAttribute("aria-label", "Monthly cost from 1 to 500 members: per seat against flat");
    expect(await totals(page)).toEqual(["$5,500,000", "$249", "$5,499,751"]);
  });
});

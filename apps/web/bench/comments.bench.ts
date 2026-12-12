import { randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { closeContexts, editor, newWorkspace, saved, signIn, type } from "../e2e/helpers.ts";
import { inviteFrom, query, sidebar, titledPage, visit } from "../e2e/sharing.ts";

/**
 * M5's timings on the real stack (M5 PR 5; docs/design/m5-acceptance.md): how long a mention takes to reach its
 * person's inbox, from the last key to the count in their sidebar, and how much longer a page opens with 200 open
 * threads on it than with none. Times are taken in Node. Not run in CI: `pnpm --filter @workspace/web bench:comments`.
 */
const RUNS = Number(process.env["BENCH_RUNS"] ?? 6);
const THREADS = 200;
const BLOCKS = 200;
const median = (n: number[]) => [...n].sort((a, b) => a - b)[Math.floor(n.length / 2)]!;

test.afterEach(closeContexts);

test("a mention reaches the inbox", async ({ browser, browserName }) => {
  const { workspaceId, invite } = newWorkspace(false, "Bench Studio", "owner");
  const owner = await signIn(browser, invite, "Olu");
  const planId = await titledPage(owner.page, "Plan");
  const mel = await signIn(browser, await inviteFrom(owner.page, "member"), "Mel");
  const inbox = sidebar(mel.page).getByRole("link", { name: /^Inbox/ });
  await expect(inbox).toHaveText("Inbox", { timeout: 30_000 });
  await visit(owner.page, `/p/${planId}`);
  const times: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    await editor(owner.page).click();
    await owner.page.keyboard.press("ControlOrMeta+End");
    await owner.page.keyboard.press("Enter");
    await type(owner.page, "Over to you @Mel");
    const option = owner.page.getByRole("listbox", { name: "Mention" }).getByRole("option", { name: "Mel", selected: true });
    await option.waitFor();
    const started = Date.now();
    await option.click();
    await mel.page.waitForFunction((n) => [...document.querySelectorAll('nav[aria-label="Pages"] a')].some((a) => a.textContent === `Inbox${n} unread`), run + 1, { polling: "raf", timeout: 60_000 });
    times.push(Date.now() - started);
    await saved(owner.page);
  }
  console.log(`${browserName}: mention to inbox, ms: ${times.join(", ")}; median ${median(times)}, most ${Math.max(...times)} (${workspaceId})`);
});

test("a page with 200 threads opens", async ({ browser, browserName }) => {
  const { invite } = newWorkspace(false, "Bench Studio", "owner");
  const owner = await signIn(browser, invite, "Olu");
  const home = await titledPage(owner.page, "Home");
  const ids: string[] = [];
  for (const title of ["Plain", "Discussed"]) {
    ids.push(await titledPage(owner.page, title));
    await editor(owner.page).click();
    await owner.page.evaluate((text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, Array.from({ length: BLOCKS }, (_, i) => `Line ${i} of what we decided`).join("\n\n"));
    await expect(editor(owner.page)).toContainText(`Line ${BLOCKS - 1} of`);
    await saved(owner.page);
  }
  const [plain, discussed] = ids as [string, string];
  const blocks = await owner.page.evaluate(() => [...document.querySelectorAll(".ProseMirror [data-id]")].map((b) => b.getAttribute("data-id")!));
  expect(blocks.length).toBeGreaterThanOrEqual(BLOCKS);
  // Whole-block threads, as the comment on a block makes; ranges are placed by the same pass (decision 0065 times them).
  const run = randomBytes(4).toString("hex");
  await query(
    `INSERT INTO app.comment_thread (id, workspace_id, page_id, scope, block_id, quote, created_by)
     SELECT $1 || '_' || n, p.workspace_id, p.id, p.scope, b, 'Line', u.id FROM app.page p, auth."user" u, unnest($3::text[]) WITH ORDINALITY AS t(b, n) WHERE p.id = $2 AND u.email = $4 RETURNING id`,
    [`tb${run}`, discussed, blocks.slice(0, THREADS), owner.email],
  );
  // A thread is shown once it has a comment.
  const body = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Is this right?" }] }] };
  await query("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) SELECT 'c' || id, id, page_id, workspace_id, scope, created_by, $2 FROM app.comment_thread WHERE page_id = $1 RETURNING id", [discussed, JSON.stringify(body)]);
  await expect(owner.page.locator(".ProseMirror .comment-anchor")).toHaveCount(THREADS, { timeout: 60_000 });
  const open = async (page: Page, id: string, marks: number) => {
    await visit(page, `/p/${home}`);
    await expect(page.getByLabel("Page title")).toHaveValue("Home");
    await page.waitForTimeout(500);
    // Timed inside the page, so the time to ask it isn't counted: from following the link to the text with its highlights.
    return page.evaluate(
      ([path, last, want]) =>
        new Promise<{ text: number; marks: number }>((resolve) => {
          const started = performance.now();
          let text = 0;
          const look = () => {
            const body = document.querySelector(".ProseMirror");
            if (text === 0 && body?.textContent?.includes(last as string)) text = performance.now() - started;
            if (text > 0 && body!.querySelectorAll(".comment-anchor").length === want) return resolve({ text, marks: performance.now() - started });
            requestAnimationFrame(look);
          };
          history.pushState(null, "", path as string);
          dispatchEvent(new PopStateEvent("popstate"));
          look();
        }),
      [`/p/${id}`, `Line ${BLOCKS - 1} of`, marks] as const,
    );
  };
  const took = { plain: [] as number[], text: [] as number[], marks: [] as number[] };
  for (let n = 0; n <= RUNS; n++) {
    const [a, b] = [await open(owner.page, plain, 0), await open(owner.page, discussed, THREADS)];
    if (n === 0) continue;
    took.plain.push(a.marks);
    took.text.push(b.text);
    took.marks.push(b.marks);
  }
  console.log(`${browserName}: opening ${BLOCKS} blocks, median ms: no threads ${median(took.plain).toFixed(0)}; ${THREADS} threads: text ${median(took.text).toFixed(0)}, with every highlight ${median(took.marks).toFixed(0)}`);
});

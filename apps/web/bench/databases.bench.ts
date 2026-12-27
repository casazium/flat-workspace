import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { test, type Page } from "@playwright/test";
import pg from "pg";
import { newContext, newEmail, signInWithCode, join } from "../e2e/helpers.ts";
import { E2E_DATABASE_URL } from "../e2e/stack.ts";

/**
 * M3's performance target on the real stack (M3 PR 7): a 10,000-row database filters and sorts in under 200 ms. The
 * database has ten properties besides the name: text, number, select, multi-select, date, checkbox, URL, a relation
 * to a 100-row database, a rollup summing a number over it, and a formula reading two of the others. Each run is a
 * new member joining from a fresh browser, as a device would. Times are taken in Node, from the action to the moment
 * the page, polled on animation frames, shows its result: the table's row count, or the row that sorts first.
 */

const ROWS = 10_000;
const PROJECTS = 100;
const RUNS = Number(process.env["BENCH_RUNS"] ?? 6);
/** With BENCH_TOTALS=1, ten totals under the table (decision 0172), and how long after an action their figures show. */
const TOTALS = process.env["BENCH_TOTALS"] === "1";
const root = new URL("../../../", import.meta.url).pathname;
const env = { ...process.env, NODE_ENV: "development", DATABASE_URL: E2E_DATABASE_URL, PUBLIC_URL: "http://localhost:4321" };

async function sql<T = unknown>(text: string, values: unknown[] = []): Promise<T[]> {
  const client = new pg.Client({ connectionString: E2E_DATABASE_URL });
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

/** The seeded values of row n (1 to ROWS), which the expected results below are computed from. */
const points = (n: number) => (n * 7919) % ROWS;
const done = (n: number) => n % 3 === 0;
const score = (n: number) => points(n) * 2 + (done(n) ? 1 : 0);
const STATUSES = ["Backlog", "Todo", "Doing", "Review", "Done"];
const status = (n: number) => STATUSES[n % STATUSES.length]!;
const title = (n: number) => `Task ${String(n).padStart(5, "0")}`;
const all = Array.from({ length: ROWS }, (_, i) => i + 1);
const first = (by: (n: number) => number) => all.reduce((best, n) => (by(n) < by(best) ? n : best));

const pid = (name: string) => `p_bench_${name.toLowerCase()}_${randomBytes(9).toString("hex")}`;

/** A workspace holding the two databases, made in Postgres as the server would hold them. */
async function seed(workspaceId: string) {
  const projects = `pb_${workspaceId}_projects`;
  const tasks = `pb_${workspaceId}_tasks`;
  const p = {
    budget: pid("budget"),
    notes: pid("notes"),
    points: pid("points"),
    status: pid("status"),
    tags: pid("tags"),
    due: pid("due"),
    done: pid("done"),
    link: pid("link"),
    project: pid("project"),
    projectBudget: pid("projectbudget"),
    score: pid("score"),
  };
  const base = { version: 0, deletedAt: null };
  const properties: Array<[string, string, object]> = [
    [projects, p.budget, { ...base, id: p.budget, name: "Budget", type: "number", format: "plain" }],
    [tasks, p.notes, { ...base, id: p.notes, name: "Notes", type: "text" }],
    [tasks, p.points, { ...base, id: p.points, name: "Points", type: "number", format: "plain" }],
    [tasks, p.status, { ...base, id: p.status, name: "Status", type: "select", options: STATUSES.map((s) => ({ id: `o_${s.toLowerCase()}`, name: s })) }],
    [tasks, p.tags, { ...base, id: p.tags, name: "Tags", type: "multiSelect", options: ["Red", "Green", "Blue", "Grey"].map((s) => ({ id: `o_${s.toLowerCase()}`, name: s })) }],
    [tasks, p.due, { ...base, id: p.due, name: "Due", type: "date" }],
    [tasks, p.done, { ...base, id: p.done, name: "Done", type: "checkbox" }],
    [tasks, p.link, { ...base, id: p.link, name: "Link", type: "url" }],
    [tasks, p.project, { ...base, id: p.project, name: "Project", type: "relation", targetDatabaseId: projects }],
    [tasks, p.projectBudget, { ...base, id: p.projectBudget, name: "Project budget", type: "rollup", relationPropertyId: p.project, targetPropertyId: p.budget, aggregate: "sum" }],
    [tasks, p.score, { ...base, id: p.score, name: "Score", type: "formula" }],
  ];
  await sql(
    `INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key) VALUES ($2, $1, NULL, 'workspace', 'database', 'Projects', 'a1'), ($3, $1, NULL, 'workspace', 'database', 'Tasks', 'a2')`,
    [workspaceId, projects, tasks],
  );
  for (const [i, [database, id, property]] of properties.entries()) {
    await sql(`INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, 'workspace', $4, $5)`, [
      id,
      database,
      workspaceId,
      `a${String(i).padStart(2, "0")}`,
      JSON.stringify(property),
    ]);
  }
  await sql(`INSERT INTO app.formula_definition (id, database_id, workspace_id, scope, language_version, source) VALUES ($1, $2, $3, 'workspace', 1, $4)`, [
    p.score,
    tasks,
    workspaceId,
    `[#${p.points}] * 2 + IF([#${p.done}]; 1; 0)`,
  ]);
  const totals = { title: "rows", [p.notes]: "filled", [p.points]: "average", [p.status]: "filled", [p.tags]: "empty", [p.due]: "latest", [p.done]: "checked", [p.project]: "filled", [p.projectBudget]: "sum", [p.score]: "sum" };
  for (const [database, name] of [
    [projects, "Table"],
    [tasks, "Table"],
  ] as const) {
    const id = `v_${database}`;
    await sql(`INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ($1, $2, $3, 'workspace', 'a0', $4)`, [
      id,
      database,
      workspaceId,
      JSON.stringify({ id, databaseId: database, name, type: "table", filters: [], sorts: [], hiddenPropertyIds: [], ...(TOTALS && database === tasks ? { columnTotals: totals } : {}) }),
    ]);
  }
  // Rows: pages of kind 'row' under their database, then their values.
  await sql(
    `INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key)
     SELECT $2 || '_' || lpad(n::text, 3, '0'), $1, $2, 'workspace', 'row', 'Project ' || lpad(n::text, 3, '0'), 'a' || lpad(n::text, 3, '0') FROM generate_series(1, $3::int) n`,
    [workspaceId, projects, PROJECTS],
  );
  await sql(
    `INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells)
     SELECT $2 || '_' || lpad(n::text, 3, '0'), $2, $1, 'workspace', jsonb_build_object($4::text, n * 100) FROM generate_series(1, $3::int) n`,
    [workspaceId, projects, PROJECTS, p.budget],
  );
  await sql(
    `INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key)
     SELECT $2 || '_' || lpad(n::text, 5, '0'), $1, $2, 'workspace', 'row', 'Task ' || lpad(n::text, 5, '0'), 'a' || lpad(n::text, 5, '0') FROM generate_series(1, $3::int) n`,
    [workspaceId, tasks, ROWS],
  );
  await sql(
    `INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells)
     SELECT $2 || '_' || lpad(n::text, 5, '0'), $2, $1, 'workspace', jsonb_build_object(
       $4::text, 'Notes for task ' || n,
       $5::text, (n * 7919) % $3::int,
       $6::text, 'o_' || lower(($11::text[])[n % 5 + 1]),
       $7::text, jsonb_build_array('o_' || lower((ARRAY['Red', 'Green', 'Blue', 'Grey'])[n % 4 + 1])),
       $8::text, to_char(date '2026-01-01' + n % 365, 'YYYY-MM-DD'),
       $9::text, n % 3 = 0,
       $10::text, 'https://example.com/tasks/' || n)
     FROM generate_series(1, $3::int) n`,
    [workspaceId, tasks, ROWS, p.notes, p.points, p.status, p.tags, p.due, p.done, p.link, STATUSES],
  );
  await sql(
    `INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row)
     SELECT $2 || '_e' || n, $2, $1, 'workspace', $5, $2 || '_' || lpad(n::text, 5, '0'), $3 || '_' || lpad((n % $6::int + 1)::text, 3, '0')
     FROM generate_series(1, $4::int) n`,
    [workspaceId, tasks, projects, ROWS, p.project, PROJECTS],
  );
  return { tasks, notes: p.notes };
}

/** Set while the table with totals is open: its rows count one more. */
let foot = 0;
const rowCount = (page: Page, n: number, limitMs = 120_000) =>
  page.waitForFunction((count) => document.querySelector('[role="grid"][aria-label="Rows"]')?.getAttribute("aria-rowcount") === String(count + 1), n + foot, {
    polling: "raf",
    timeout: limitMs,
  });
const firstRow = (page: Page, name: string, limitMs = 120_000) =>
  page.waitForFunction((t) => document.querySelector('[role="grid"][aria-label="Rows"] [role="rowheader"]')?.textContent?.includes(t) === true, name, {
    polling: "raf",
    timeout: limitMs,
  });
const cellText = (page: Page, property: string, row: string, expected: RegExp, limitMs = 120_000) =>
  page.waitForFunction(
    ([label, source]) => new RegExp(source as string).test(document.querySelector(`[role="gridcell"][aria-label="${label}"]`)?.textContent ?? ""),
    [`${property}, ${row}`, expected.source] as const,
    { polling: "raf", timeout: limitMs },
  );

/** Waits for the totals of `n` rows, which are drawn together, and adds how long after `since` that was. */
async function totalsOf(page: Page, notes: string, n: number, run: Run, key: string, since: number) {
  if (!TOTALS) return;
  await page.waitForFunction(([id, text]) => document.querySelector(`[data-total="${id}"]`)?.textContent === text, [notes, `Filled in ${n.toLocaleString("en-US")}`] as const, { polling: "raf", timeout: 120_000 });
  run[`${key}: its totals`] = Date.now() - since;
}

type Run = Record<string, number>;

test("a 10,000-row database filters and sorts on the real stack", async ({ browser }, info) => {
  const config = info.project.name;
  const workspaceId = `w_benchdb_${randomBytes(4).toString("hex")}`;
  const out = execFileSync("node", ["src/admin/bin.ts", "invite", workspaceId, "Bench", "Studio", "--uses", String(RUNS + 2), "--role", "member"], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  // Each run joins as a new member, and Free has three.
  execFileSync("node", ["src/admin/bin.ts", "plan", workspaceId, "team"], { cwd: `${root}apps/server`, env, encoding: "utf8" });
  const invite = new URL(/link:\s+(\S+)/.exec(out)![1]!);
  const { tasks, notes } = await seed(workspaceId);

  const doneCount = all.filter((n) => status(n) === "Done").length;
  const over = 10_000;
  const scoreOver = all.filter((n) => score(n) > over).length;
  const doneAndOver = all.filter((n) => status(n) === "Done" && score(n) > over).length;
  const lowestPoints = title(first(points));
  const highestScore = title(first((n) => -score(n)));
  const highestScoreDone = title(all.filter((n) => status(n) === "Done").reduce((best, n) => (score(n) > score(best) ? n : best)));

  const runs: Run[] = [];
  for (let i = 0; i < RUNS; i++) {
    const context = await newContext(browser);
    const page = await context.newPage();
    if (config === "chromium-4x") await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await page.goto(invite.pathname + invite.hash);
    await signInWithCode(page, newEmail(`benchdb${i}`));
    await page.getByLabel("Your name").fill(`Bench ${i}`);
    await join(page);
    const run: Run = {};

    // 1. Opening the database from the device's copy: every row counted, and the first row's formula and rollup
    //    computed. The first visit waits for the first sync and isn't timed.
    const nav = page.getByRole("navigation", { name: "Pages" });
    await nav.getByRole("link", { name: "Tasks" }).click({ timeout: 120_000 });
    foot = TOTALS ? 1 : 0;
    await rowCount(page, ROWS, 300_000);
    foot = 0;
    await nav.getByRole("link", { name: "Projects" }).click();
    await rowCount(page, PROJECTS);
    foot = TOTALS ? 1 : 0;
    let t = Date.now();
    await nav.getByRole("link", { name: "Tasks" }).click();
    await rowCount(page, ROWS);
    await cellText(page, "Score", title(1), new RegExp(`^${score(1).toLocaleString("en-US").replace(",", ",?")}$`));
    await cellText(page, "Project budget", title(1), /^200$/);
    run["open, 10,000 rows with results"] = Date.now() - t;
    await totalsOf(page, notes, ROWS, run, "open", t);

    // 2. Filters: a select, then a formula, then both; each timed from the last change to the row count.
    await page.getByRole("button", { name: /^Filter/ }).click();
    await page.getByRole("button", { name: "+ Add a filter" }).click();
    await page.getByLabel("Filter 1 property").selectOption({ label: "Status" });
    t = Date.now();
    await page.getByLabel("Filter 1 value").selectOption({ label: "Done" });
    await rowCount(page, doneCount);
    run["filter by select"] = Date.now() - t;
    await totalsOf(page, notes, doneCount, run, "filter by select", t);

    await page.getByRole("button", { name: "+ Add a filter" }).click();
    await page.getByLabel("Filter 2 property").selectOption({ label: "Score" });
    await page.getByLabel("Filter 2 condition").selectOption({ label: ">" });
    await page.getByLabel("Filter 2 value").fill(String(over));
    t = Date.now();
    await page.getByLabel("Filter 2 value").press("Enter");
    await rowCount(page, doneAndOver);
    run["add a formula filter"] = Date.now() - t;
    await totalsOf(page, notes, doneAndOver, run, "add a formula filter", t);

    t = Date.now();
    await page.getByRole("button", { name: "Remove filter 1" }).click();
    await rowCount(page, scoreOver);
    run["remove a filter"] = Date.now() - t;
    await totalsOf(page, notes, scoreOver, run, "remove a filter", t);

    t = Date.now();
    await page.getByRole("button", { name: "Remove filter 1" }).click();
    await rowCount(page, ROWS);
    run["remove the last filter"] = Date.now() - t;
    await totalsOf(page, notes, ROWS, run, "remove the last filter", t);

    // 3. Sorts: by a number, then by the formula, timed until the row that sorts first is the first shown.
    await page.getByRole("button", { name: /^Sort/ }).click();
    await page.getByRole("button", { name: "+ Add a sort" }).click();
    await firstRow(page, title(1));
    t = Date.now();
    await page.getByLabel("Sort 1 property").selectOption({ label: "Points" });
    await firstRow(page, lowestPoints);
    run["sort by number"] = Date.now() - t;

    await page.getByLabel("Sort 1 property").selectOption({ label: "Score" });
    t = Date.now();
    await page.getByLabel("Sort 1 direction").selectOption("desc");
    await firstRow(page, highestScore);
    run["sort by formula"] = Date.now() - t;

    // 4. A filter on the sorted view.
    await page.getByRole("button", { name: /^Filter/ }).click();
    await page.getByRole("button", { name: "+ Add a filter" }).click();
    await page.getByLabel("Filter 1 property").selectOption({ label: "Status" });
    t = Date.now();
    await page.getByLabel("Filter 1 value").selectOption({ label: "Done" });
    await rowCount(page, doneCount);
    await firstRow(page, highestScoreDone);
    run["filter the sorted view"] = Date.now() - t;

    // The view's filters and sorts are shared: once they are stored, clear them for the next member.
    for (const started = Date.now(); ; ) {
      const [view] = await sql<{ f: number; s: number }>(`SELECT jsonb_array_length(view->'filters') AS f, jsonb_array_length(view->'sorts') AS s FROM app.database_view WHERE database_id = $1`, [tasks]);
      if (view?.f === 1 && view.s === 1) break;
      if (Date.now() - started > 60_000) throw new Error("the view's changes didn't reach Postgres");
      await new Promise((r) => setTimeout(r, 50));
    }
    await sql(`UPDATE app.database_view SET view = jsonb_set(jsonb_set(view, '{filters}', '[]'), '{sorts}', '[]') WHERE database_id = $1`, [tasks]);
    await context.close();
    runs.push(run);
    console.log(config, i, JSON.stringify(run));
  }
  // The first run warms the caches and isn't counted.
  const counted = runs.slice(1);
  const ms = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(q * xs.length) - 1)]!;
  for (const key of Object.keys(runs[0]!)) {
    const xs = counted.map((r) => r[key]!);
    if (xs.length > 0) console.log(`RESULT ${config} | ${key} | ${ms(xs, 0.5)} / ${ms(xs, 0.95)}`);
  }
});

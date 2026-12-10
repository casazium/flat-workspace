import { testDatabase } from "@workspace/db/testing";
import { validateStored } from "@workspace/formula";
import { Property, View } from "@workspace/schema";
import { FIRST_KEY } from "@workspace/schema/order";
import { formulaReferences } from "@workspace/schema/title";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ensureWorkspace } from "../invites.ts";
import { mirrorId } from "../upload/databases.ts";
import { runAdmin } from "./admin.ts";
import { DEMO_PROJECTS, DEMO_TASKS, seedDemoDatabases } from "./demo-databases.ts";

/**
 * `admin seed-database` (staging on Coolify): the demo Projects and Tasks databases, held as the server holds databases
 * a person made, with the formula's graph status a guest's device needs.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

const q = async <T>(text: string, values: unknown[] = []) => (await pool.query(text, values)).rows as T[];
const count = async (table: string, workspaceId: string) => Number((await q<{ n: string }>(`SELECT count(*) AS n FROM app.${table} WHERE workspace_id = $1`, [workspaceId]))[0]!.n);
async function run(...argv: string[]): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await runAdmin(argv, pool, "https://staging.example.test", (line) => lines.push(line));
  return { code, lines };
}
let n = 0;
let ws = "";
beforeEach(async () => {
  ws = `w_demo_${++n}`;
  await ensureWorkspace(pool, ws, "Demo");
});

describe("positive", () => {
  it("makes Projects and Tasks: valid properties and views, a board by Status, and every row with its cells", async () => {
    const { projects, tasks } = await seedDemoDatabases(pool, ws);
    const pages = await q<{ id: string; kind: string; title: string; parent_id: string | null; scope: string }>(
      "SELECT id, kind, title, parent_id, scope FROM app.page WHERE workspace_id = $1 AND kind = 'database' ORDER BY sort_key COLLATE \"C\"",
      [ws],
    );
    expect(pages).toEqual([
      { id: projects, kind: "database", title: "Projects", parent_id: null, scope: "workspace" },
      { id: tasks, kind: "database", title: "Tasks", parent_id: null, scope: "workspace" },
    ]);
    const props = await q<{ database_id: string; property: unknown }>("SELECT database_id, property FROM app.database_property WHERE workspace_id = $1 ORDER BY position", [ws]);
    for (const row of props) expect(() => Property.parse(row.property)).not.toThrow();
    expect(props.filter((r) => r.database_id === projects).map((r) => (r.property as Property).type)).toEqual(["select", "date", "checkbox", "relation", "rollup"]);
    expect(props.filter((r) => r.database_id === tasks).map((r) => (r.property as Property).type)).toEqual(["number", "checkbox", "relation", "formula"]);
    const views = (await q<{ view: unknown }>("SELECT view FROM app.database_view WHERE workspace_id = $1 ORDER BY position", [ws])).map((r) => View.parse(r.view));
    const status = props.find((r) => (r.property as Property).name === "Status")!.property as Property;
    expect(views.map((v) => [v.databaseId, v.type])).toEqual([
      [projects, "table"],
      [projects, "board"],
      [tasks, "table"],
    ]);
    expect(views[1]!.groupByPropertyId).toBe(status.id);
    const rows = await q<{ title: string; database_id: string }>(
      "SELECT p.title, v.database_id FROM app.page p JOIN app.row_values v ON v.id = p.id WHERE p.workspace_id = $1 AND p.kind = 'row' ORDER BY v.database_id = $2 DESC, p.sort_key COLLATE \"C\"",
      [ws, projects],
    );
    expect(rows.map((r) => r.title)).toEqual([...DEMO_PROJECTS.map((p) => p.title), ...DEMO_TASKS.map((t) => t.title)]);
    // The formula is stored as an upload would store it: valid against Tasks' properties, reading Done and Hours.
    const [definition] = await q<{ source: string; language_version: number }>("SELECT source, language_version FROM app.formula_definition WHERE database_id = $1", [tasks]);
    const taskProps = props.filter((r) => r.database_id === tasks).map((r) => r.property as Property);
    expect(validateStored({ languageVersion: definition!.language_version, source: definition!.source }, formulaReferences(tasks, taskProps), "").ok).toBe(true);
    const id = (name: string) => taskProps.find((p) => p.name === name)!.id;
    expect(definition!.source).toBe(`IF([#${id("Done")}]; 0; [#${id("Hours")}])`);
  });

  it("links each task to its project both ways, as the server writes a two-way relation, and computes the graph status", async () => {
    const { projects, tasks } = await seedDemoDatabases(pool, ws);
    const edges = await q<{ id: string; database_id: string; from_row: string; to_row: string }>("SELECT id, database_id, from_row, to_row FROM app.relation_edge WHERE workspace_id = $1", [ws]);
    const forward = edges.filter((e) => e.database_id === tasks);
    expect(forward).toHaveLength(DEMO_TASKS.length);
    for (const edge of forward) {
      expect(edges).toContainEqual({ id: mirrorId(edge.id), database_id: projects, from_row: edge.to_row, to_row: edge.from_row });
    }
    const titleOf = new Map((await q<{ id: string; title: string }>("SELECT id, title FROM app.page WHERE workspace_id = $1", [ws])).map((r) => [r.id, r.title]));
    expect(forward.map((e) => [titleOf.get(e.from_row), titleOf.get(e.to_row)]).sort()).toEqual(DEMO_TASKS.map((t) => [t.title, DEMO_PROJECTS[t.project]!.title]).sort());
    const statuses = await q<{ database_id: string; state: string; effective_version: number; date_target: boolean }>(
      "SELECT database_id, state, effective_version, date_target FROM app.formula_graph_status WHERE workspace_id = $1 ORDER BY database_id = $2 DESC",
      [ws, projects],
    );
    expect(statuses).toEqual([
      { database_id: projects, state: "ok", effective_version: 1, date_target: false },
      { database_id: tasks, state: "ok", effective_version: 1, date_target: false },
    ]);
  });

  it("is `admin seed-database`, which prints both ids", async () => {
    const { code, lines } = await run("seed-database", ws);
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`^seeded the Projects \\((\\S+)\\) and Tasks \\((\\S+)\\) databases in ${ws}$`));
    expect(await count("page", ws)).toBe(2 + DEMO_PROJECTS.length + DEMO_TASKS.length);
  });
});

describe("negative", () => {
  it("refuses a workspace that doesn't exist, and writes nothing", async () => {
    await expect(seedDemoDatabases(pool, "w_nowhere")).rejects.toThrow("no workspace w_nowhere");
    expect(await count("page", "w_nowhere")).toBe(0);
    expect(await run("seed-database", "w_nowhere")).toEqual({ code: 1, lines: ["no workspace w_nowhere"] });
  });

  it("refuses to seed twice, and leaves the first seeding as it was", async () => {
    await seedDemoDatabases(pool, ws);
    const before = await Promise.all(["page", "database_property", "relation_edge", "row_values", "formula_graph_status"].map((t) => count(t, ws)));
    expect(await run("seed-database", ws)).toEqual({ code: 1, lines: [`workspace ${ws} already has a Projects or Tasks database`] });
    expect(await Promise.all(["page", "database_property", "relation_edge", "row_values", "formula_graph_status"].map((t) => count(t, ws)))).toEqual(before);
  });

  it("prints the usage without exactly one workspace id", async () => {
    for (const argv of [["seed-database"], ["seed-database", ws, "extra"]]) expect((await run(...argv)).code).toBe(2);
    expect(await count("page", ws)).toBe(0);
  });
});

describe("edge cases", () => {
  it("in an empty workspace, Projects takes the first key; after other pages, it and Tasks come last", async () => {
    const { projects } = await seedDemoDatabases(pool, ws);
    expect((await q<{ sort_key: string }>("SELECT sort_key FROM app.page WHERE id = $1", [projects]))[0]!.sort_key).toBe(FIRST_KEY);

    const other = `w_demo_${++n}`;
    await ensureWorkspace(pool, other, "Other");
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key) VALUES ($1, $2, NULL, 'Welcome', 'a0000'), ($3, $2, NULL, 'Zed', 'z')", [`pg_${other}_1`, other, `pg_${other}_2`]);
    await seedDemoDatabases(pool, other);
    const order = await q<{ title: string }>(`SELECT title FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL ORDER BY sort_key COLLATE "C"`, [other]);
    expect(order.map((r) => r.title)).toEqual(["Welcome", "Zed", "Projects", "Tasks"]);
  });

  it("seeds again once the demo databases are in the trash, or when a Projects database is only someone's Private one", async () => {
    const first = await seedDemoDatabases(pool, ws);
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = ANY($1)", [[first.projects, first.tasks]]);
    await expect(seedDemoDatabases(pool, ws)).resolves.toBeDefined();

    const other = `w_demo_${++n}`;
    await ensureWorkspace(pool, other, "Other");
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'Pat', $1 || '@example.test', true)`, [`u_${other}`]);
    await pool.query(
      "INSERT INTO app.page (id, workspace_id, parent_id, scope, owner_id, kind, title, sort_key) VALUES ($1, $2, NULL, 'private', $3, 'database', 'Projects', 'a0000')",
      [`pg_${other}_private`, other, `u_${other}`],
    );
    await expect(seedDemoDatabases(pool, other)).resolves.toBeDefined();
  });

  it("gives every id a fresh random part, so two workspaces' demo rows never collide", async () => {
    const a = await seedDemoDatabases(pool, ws);
    const other = `w_demo_${++n}`;
    await ensureWorkspace(pool, other, "Other");
    const b = await seedDemoDatabases(pool, other);
    expect(new Set([a.projects, a.tasks, b.projects, b.tasks]).size).toBe(4);
    const props = await q<{ id: string }>("SELECT id FROM app.database_property WHERE workspace_id = ANY($1)", [[ws, other]]);
    expect(new Set(props.map((p) => p.id)).size).toBe(props.length);
  });
});

import { randomBytes } from "node:crypto";
import { validateStored } from "@workspace/formula";
import { Property, type View } from "@workspace/schema";
import { keyAfter } from "@workspace/schema/order";
import { formulaReferences } from "@workspace/schema/title";
import type pg from "pg";
import { refreshGraphStatus } from "../graph-status.ts";
import { mirrorId } from "../upload/databases.ts";

/**
 * Demo databases for staging (M3): **Projects** and **Tasks**, linked both ways, so a partner's first look shows a
 * table, a board, a relation, a rollup and a formula. Written straight into Postgres in one transaction, as the server
 * would hold them, after the workspace's other top-level pages; then the formulas' graph status is computed, as an
 * upload would. Each property is checked against `@workspace/schema`, and the formula as an upload's is, first. Seeding
 * again is refused.
 */

const PROJECT_STATUSES = ["Planned", "In progress", "Done"] as const;
type Project = { title: string; status: (typeof PROJECT_STATUSES)[number]; due: string; shipped: boolean };
type Task = { title: string; project: number; hours: number; done: boolean };

export const DEMO_PROJECTS: readonly Project[] = [
  { title: "Website refresh", status: "In progress", due: "2027-01-29", shipped: false },
  { title: "Customer onboarding guide", status: "Planned", due: "2027-02-12", shipped: false },
  { title: "Pricing page", status: "Done", due: "2026-12-04", shipped: true },
];
export const DEMO_TASKS: readonly Task[] = [
  { title: "Draft the new home page", project: 0, hours: 6, done: true },
  { title: "Pick photos", project: 0, hours: 2, done: false },
  { title: "Review copy with the team", project: 0, hours: 3, done: false },
  { title: "Outline the guide", project: 1, hours: 4, done: false },
  { title: "Record a two-minute tour", project: 1, hours: 5, done: false },
  { title: "Compare plans with a calculator", project: 2, hours: 8, done: true },
];

const random = (bytes: number) => randomBytes(bytes).toString("base64url");
const propertyId = () => `p_${random(16)}`;

/** Makes the demo databases in `workspaceId`, and returns their page ids. */
export async function seedDemoDatabases(pool: pg.Pool, workspaceId: string): Promise<{ projects: string; tasks: string }> {
  const projects = `p${random(12)}`;
  const tasks = `p${random(12)}`;
  const p = {
    status: propertyId(),
    due: propertyId(),
    shipped: propertyId(),
    tasks: propertyId(),
    taskHours: propertyId(),
    hours: propertyId(),
    done: propertyId(),
    project: propertyId(),
    left: propertyId(),
  };
  const option = (name: string) => `o_${name.toLowerCase().replace(/ /g, "_")}`;
  const base = { version: 0, deletedAt: null };
  const properties: Array<[database: string, property: Property]> = [
    [projects, { ...base, id: p.status, name: "Status", type: "select", options: PROJECT_STATUSES.map((s) => ({ id: option(s), name: s })) }],
    [projects, { ...base, id: p.due, name: "Due", type: "date" }],
    [projects, { ...base, id: p.shipped, name: "Shipped", type: "checkbox" }],
    [projects, { ...base, id: p.tasks, name: "Tasks", type: "relation", targetDatabaseId: tasks, backlinkPropertyId: p.project }],
    [projects, { ...base, id: p.taskHours, name: "Task hours", type: "rollup", relationPropertyId: p.tasks, targetPropertyId: p.hours, aggregate: "sum" }],
    [tasks, { ...base, id: p.hours, name: "Hours", type: "number", format: "plain" }],
    [tasks, { ...base, id: p.done, name: "Done", type: "checkbox" }],
    [tasks, { ...base, id: p.project, name: "Project", type: "relation", targetDatabaseId: projects, backlinkPropertyId: p.tasks }],
    [tasks, { ...base, id: p.left, name: "Hours left", type: "formula" }],
  ];
  for (const [, property] of properties) Property.parse(property);
  const source = `IF([#${p.done}]; 0; [#${p.hours}])`;
  const references = formulaReferences(
    tasks,
    properties.filter(([database]) => database === tasks).map(([, property]) => property),
  );
  const checked = validateStored({ languageVersion: 1, source }, references, "");
  if (!checked.ok) throw new Error(`the demo formula is invalid: ${checked.errors[0]!.code}`);
  const views: Array<[database: string, view: View]> = [
    [projects, { id: `v${random(12)}`, databaseId: projects, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] }],
    [projects, { id: `v${random(12)}`, databaseId: projects, name: "Board", type: "board", filters: [], sorts: [], groupByPropertyId: p.status, hiddenPropertyIds: [] }],
    [tasks, { id: `v${random(12)}`, databaseId: tasks, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] }],
  ];

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const workspace = await client.query("SELECT 1 FROM app.workspace WHERE id = $1 FOR UPDATE", [workspaceId]);
    if (workspace.rowCount === 0) throw new Error(`no workspace ${workspaceId}`);
    const seeded = await client.query(
      `SELECT 1 FROM app.page WHERE workspace_id = $1 AND kind = 'database' AND parent_id IS NULL AND scope = 'workspace' AND title IN ('Projects', 'Tasks') AND trashed_at IS NULL`,
      [workspaceId],
    );
    if (seeded.rowCount !== 0) throw new Error(`workspace ${workspaceId} already has a Projects or Tasks database`);
    const last = await client.query<{ key: string | null }>(
      `SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = 'workspace'`,
      [workspaceId],
    );
    const projectsKey = keyAfter(last.rows[0]!.key);
    const page = (id: string, parentId: string | null, kind: "database" | "row", title: string, sortKey: string) =>
      client.query(`INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key) VALUES ($1, $2, $3, 'workspace', $4, $5, $6)`, [
        id,
        workspaceId,
        parentId,
        kind,
        title,
        sortKey,
      ]);
    await page(projects, null, "database", "Projects", projectsKey);
    await page(tasks, null, "database", "Tasks", keyAfter(projectsKey));

    let position: string | null = null;
    for (const [database, property] of properties) {
      position = keyAfter(position);
      await client.query(`INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, 'workspace', $4, $5)`, [
        property.id,
        database,
        workspaceId,
        position,
        JSON.stringify(property),
      ]);
    }
    await client.query(`INSERT INTO app.formula_definition (id, database_id, workspace_id, scope, language_version, source) VALUES ($1, $2, $3, 'workspace', 1, $4)`, [
      p.left,
      tasks,
      workspaceId,
      source,
    ]);
    position = null;
    for (const [database, view] of views) {
      position = keyAfter(position);
      await client.query(`INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ($1, $2, $3, 'workspace', $4, $5)`, [
        view.id,
        database,
        workspaceId,
        position,
        JSON.stringify(view),
      ]);
    }

    const row = async (database: string, title: string, sortKey: string, cells: Record<string, unknown>) => {
      const id = `p${random(12)}`;
      await page(id, database, "row", title, sortKey);
      await client.query(`INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ($1, $2, $3, 'workspace', $4)`, [id, database, workspaceId, JSON.stringify(cells)]);
      return id;
    };
    const projectRows: string[] = [];
    let key: string | null = null;
    for (const project of DEMO_PROJECTS) {
      key = keyAfter(key);
      projectRows.push(await row(projects, project.title, key, { [p.status]: option(project.status), [p.due]: project.due, [p.shipped]: project.shipped }));
    }
    key = null;
    for (const task of DEMO_TASKS) {
      key = keyAfter(key);
      const id = await row(tasks, task.title, key, { [p.hours]: task.hours, [p.done]: task.done });
      // Each link and its mirror, as the server writes a two-way relation's edges.
      const edge = `e${random(12)}`;
      await client.query(
        `INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) VALUES ($1, $2, $3, 'workspace', $4, $5, $6), ($7, $8, $3, 'workspace', $9, $6, $5)`,
        [edge, tasks, workspaceId, p.project, id, projectRows[task.project]!, mirrorId(edge), projects, p.tasks],
      );
    }
    await refreshGraphStatus(client, [workspaceId]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  return { projects, tasks };
}

import { formulaGraphStatus, type SchemaSnapshot } from "@workspace/formula";
import { FormulaDefinition, Property } from "@workspace/schema";
import { TITLE_NAME, titlePropertyId } from "@workspace/schema/title";
import type pg from "pg";
import { lockWorkspaces } from "./upload/store.ts";

/**
 * The server's graph status of each formula and rollup property (formula semantics, sections 9a and 12; M3 PR 6c,
 * decision 0053). A database guest holds only the databases shared with them, so their evaluator can't see a cycle,
 * too much depth, a deleted piece or a date-typed target in a database they can't read. This computes those facts from
 * the workspace section's whole schema, as a member's device has it, and stores them in `app.formula_graph_status`,
 * which only guests sync. Private databases are left out: no guest reads one, and no member but its owner sees it.
 *
 * It runs inside the transaction of each upload that changes a property, a formula's definition or a database page,
 * and rewrites only rows whose status changed, so an unchanged workspace syncs nothing.
 */

type StatusRow = { id: string; database_id: string; state: string; effective_version: number; date_target: boolean };

/** The workspace section's schema and definitions, as a member's device reads them. */
async function snapshotOf(db: pg.ClientBase, workspaceId: string) {
  const { rows: databases } = await db.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND kind = 'database' AND scope = 'workspace' ORDER BY id", [workspaceId]);
  const ids = databases.map((d) => d.id);
  const [{ rows: properties }, { rows: definitions }] = await Promise.all([
    db.query<{ database_id: string; property: unknown }>("SELECT database_id, property FROM app.database_property WHERE database_id = ANY($1) ORDER BY position, id", [ids]),
    db.query<{ id: string; database_id: string; language_version: number; source: string; rev: number; disabled: boolean; updated_by: string | null; updated_at: Date }>(
      "SELECT id, database_id, language_version, source, rev, disabled, updated_by, updated_at FROM app.formula_definition WHERE database_id = ANY($1)",
      [ids],
    ),
  ]);
  const byDatabase = new Map<string, Property[]>(ids.map((id) => [id, []]));
  // A property this server can't read (written by a newer one) is left out, as a device leaves it out.
  for (const row of properties) {
    const parsed = Property.safeParse(row.property);
    if (parsed.success) byDatabase.get(row.database_id)!.push(parsed.data);
  }
  const schema: SchemaSnapshot = {
    databases: ids.map((id) => ({
      id,
      titlePropertyId: titlePropertyId(id),
      properties: [...byDatabase.get(id)!, { id: titlePropertyId(id), name: TITLE_NAME, type: "text", version: 0, deletedAt: null }],
    })),
  };
  const parsedDefinitions = new Map<string, FormulaDefinition>();
  for (const d of definitions) {
    const parsed = FormulaDefinition.safeParse({
      propertyId: d.id,
      databaseId: d.database_id,
      languageVersion: d.language_version,
      source: d.source,
      rev: d.rev,
      disabled: d.disabled,
      updatedBy: d.updated_by,
      updatedAt: d.updated_at.toISOString(),
    });
    if (parsed.success) parsedDefinitions.set(d.id, parsed.data);
  }
  return { schema, definitions: parsedDefinitions };
}

/** Computes and stores the graph status of every formula and rollup in each workspace's section. */
export async function refreshGraphStatus(db: pg.ClientBase, workspaceIds: readonly string[]): Promise<void> {
  for (const workspaceId of [...new Set(workspaceIds)].sort()) {
    const { schema, definitions } = await snapshotOf(db, workspaceId);
    const databaseOf = new Map(schema.databases.flatMap((d) => d.properties.map((p) => [p.id, d.id] as const)));
    const rows: StatusRow[] = [...formulaGraphStatus(schema, definitions)].map(([id, s]) => ({
      id,
      database_id: databaseOf.get(id)!,
      state: s.state,
      effective_version: s.effectiveVersion,
      date_target: s.dateTarget,
    }));
    await db.query(
      `WITH want AS (
         SELECT * FROM unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::boolean[]) AS t(id, database_id, state, effective_version, date_target)
       ), gone AS (
         DELETE FROM app.formula_graph_status s WHERE s.workspace_id = $1 AND NOT EXISTS (SELECT 1 FROM want w WHERE w.id = s.id)
       )
       INSERT INTO app.formula_graph_status AS s (id, database_id, workspace_id, state, effective_version, date_target)
       SELECT id, database_id, $1, state, effective_version, date_target FROM want
       ON CONFLICT (id) DO UPDATE SET database_id = EXCLUDED.database_id, workspace_id = EXCLUDED.workspace_id, state = EXCLUDED.state,
         effective_version = EXCLUDED.effective_version, date_target = EXCLUDED.date_target
       WHERE (s.database_id, s.workspace_id, s.state, s.effective_version, s.date_target)
         IS DISTINCT FROM (EXCLUDED.database_id, EXCLUDED.workspace_id, EXCLUDED.state, EXCLUDED.effective_version, EXCLUDED.date_target)`,
      [workspaceId, rows.map((r) => r.id), rows.map((r) => r.database_id), rows.map((r) => r.state), rows.map((r) => r.effective_version), rows.map((r) => r.date_target)],
    );
  }
}

/** Every workspace with a formula or rollup property but no status for it yet: those made before this table was. */
export async function refreshMissingGraphStatus(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ workspace_id: string }>(
    `SELECT DISTINCT p.workspace_id FROM app.database_property p JOIN app.page d ON d.id = p.database_id AND d.scope = 'workspace'
     WHERE p.property->>'type' IN ('formula', 'rollup') AND NOT EXISTS (SELECT 1 FROM app.formula_graph_status s WHERE s.id = p.id)`,
  );
  for (const { workspace_id } of rows) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // The lock every upload to the workspace takes, so a status can't be computed from a schema changing under it.
      await lockWorkspaces(client, [workspace_id]);
      await refreshGraphStatus(client, [workspace_id]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return rows.length;
}

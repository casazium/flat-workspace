import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PowerSyncDatabase } from "@powersync/node";
import type { Property } from "@workspace/schema";
import { issueToken } from "../jwt.ts";
import { contractConnector, type ContractConnector } from "../m2/connector.ts";
import type { Meta } from "./ops.ts";
import { DatabaseSchema } from "./schema.ts";

/**
 * A device for M3's databases: PowerSync's Node client with M2's contract connector. Every local write carries
 * `_metadata`; cell edits list the properties they changed, and formula edits the revision they started from and the
 * device's previous queued edit of the same formula.
 */
export type DatabaseClientOptions = { serviceUrl: string; uploadUrl: string; now?: () => number };
export type LocalRow = { id: string; database_id: string; cells: Record<string, unknown> };
export type LocalDefinition = { id: string; source: string; rev: number };
export type LocalConflict = { id: string; property_id: string; author_id: string; source: string; base_rev: number };

export class DatabaseClient {
  readonly userId: string;
  readonly db: PowerSyncDatabase;
  readonly connector: ContractConnector;
  private readonly dir: string;
  private readonly now: () => number;

  private constructor(userId: string, db: PowerSyncDatabase, connector: ContractConnector, dir: string, now: () => number) {
    this.userId = userId;
    this.db = db;
    this.connector = connector;
    this.dir = dir;
    this.now = now;
  }

  static async open(userId: string, { serviceUrl, uploadUrl, now = Date.now }: DatabaseClientOptions): Promise<DatabaseClient> {
    const dir = mkdtempSync(join(tmpdir(), "ps-m3-"));
    const db = new PowerSyncDatabase({
      schema: DatabaseSchema,
      database: { dbFilename: `${userId}-${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } },
    });
    await db.init();
    const connector = contractConnector({ serviceUrl, uploadUrl, installId: `install-${randomUUID()}`, token: () => issueToken(userId) });
    const client = new DatabaseClient(userId, db, connector, dir, now);
    await client.goOnline();
    return client;
  }

  private metadata(extra: Omit<Meta, "opId" | "createdAt"> = {}): { json: string; opId: string } {
    const opId = randomUUID();
    return { json: JSON.stringify({ opId, createdAt: this.now(), ...extra }), opId };
  }

  /** A formula property and its empty definition, in one local transaction, so they upload together. */
  async addProperty(workspaceId: string, databaseId: string, property: Property, position = "z"): Promise<void> {
    await this.db.writeTransaction(async (tx) => {
      await tx.execute("INSERT INTO database_property (id, workspace_id, database_id, position, property, _metadata) VALUES (?, ?, ?, ?, ?, ?)", [
        property.id,
        workspaceId,
        databaseId,
        position,
        JSON.stringify(property),
        this.metadata().json,
      ]);
      if (property.type === "formula") {
        await tx.execute("INSERT INTO formula_definition (id, workspace_id, database_id, language_version, source, rev, _metadata) VALUES (?, ?, ?, 1, '', 0, ?)", [
          property.id,
          workspaceId,
          databaseId,
          this.metadata().json,
        ]);
      }
    });
  }

  async addRow(id: string, workspaceId: string, databaseId: string, cells: Record<string, unknown>): Promise<void> {
    await this.db.execute("INSERT INTO row_values (id, workspace_id, database_id, cells, _metadata) VALUES (?, ?, ?, ?, ?)", [
      id,
      workspaceId,
      databaseId,
      JSON.stringify(cells),
      this.metadata().json,
    ]);
  }

  /** Change some cells of a row on this device (null clears one). The write lists exactly the properties it changed. */
  async setCells(rowId: string, patch: Record<string, unknown>): Promise<void> {
    const props = Object.keys(patch);
    if (props.length === 0) throw new RangeError("nothing to change");
    await this.db.writeTransaction(async (tx) => {
      const current = await tx.getOptional<{ cells: string }>("SELECT cells FROM row_values WHERE id = ?", [rowId]);
      if (!current) throw new Error(`row ${rowId} isn't on this device`);
      const cells = { ...(JSON.parse(current.cells) as Record<string, unknown>), ...patch };
      for (const p of props) if (patch[p] === null) delete cells[p];
      await tx.execute("UPDATE row_values SET cells = ?, _metadata = ? WHERE id = ?", [JSON.stringify(cells), this.metadata({ props }).json, rowId]);
    });
  }

  /**
   * Edit a formula's source. baseRev is the revision this device has; if an edit of the same formula is still queued,
   * this one names it in afterOpId, so the server sees one device's chain rather than two conflicting edits.
   */
  async editFormula(propertyId: string, source: string): Promise<string> {
    return this.db.writeTransaction(async (tx) => {
      const def = await tx.getOptional<{ rev: number }>("SELECT rev FROM formula_definition WHERE id = ?", [propertyId]);
      if (!def) throw new Error(`formula ${propertyId} isn't on this device`);
      const queued = await tx.getOptional<{ data: string }>(
        "SELECT data FROM ps_crud WHERE json_extract(data, '$.type') = 'formula_definition' AND json_extract(data, '$.id') = ? ORDER BY id DESC LIMIT 1",
        [propertyId],
      );
      const afterOpId = queued ? (JSON.parse((JSON.parse(queued.data) as { metadata: string }).metadata) as { opId: string }).opId : undefined;
      const { json, opId } = this.metadata({ baseRev: def.rev, ...(afterOpId === undefined ? {} : { afterOpId }) });
      await tx.execute("UPDATE formula_definition SET source = ?, _metadata = ? WHERE id = ?", [source, json, propertyId]);
      return opId;
    });
  }

  async removeRow(id: string): Promise<void> {
    await this.db.execute("UPDATE row_values SET _deleted = TRUE, _metadata = ? WHERE id = ?", [this.metadata().json, id]);
  }

  async rows(): Promise<LocalRow[]> {
    const rows = await this.db.getAll<{ id: string; database_id: string; cells: string }>("SELECT id, database_id, cells FROM row_values ORDER BY id");
    return rows.map((r) => ({ ...r, cells: JSON.parse(r.cells) as Record<string, unknown> }));
  }

  async row(id: string): Promise<Record<string, unknown> | undefined> {
    return (await this.rows()).find((r) => r.id === id)?.cells;
  }

  definition(id: string): Promise<LocalDefinition | null> {
    return this.db.getOptional<LocalDefinition>("SELECT id, source, rev FROM formula_definition WHERE id = ?", [id]);
  }

  conflicts(): Promise<LocalConflict[]> {
    return this.db.getAll<LocalConflict>("SELECT id, property_id, author_id, source, base_rev FROM property_conflicts ORDER BY id");
  }

  async count(table: "row_values" | "database_property" | "formula_definition" | "property_conflicts"): Promise<number> {
    return (await this.db.get<{ n: number }>(`SELECT count(*) AS n FROM ${table}`)).n;
  }

  async pendingWrites(): Promise<number> {
    return (await this.db.getUploadQueueStats()).count;
  }

  async waitForFirstSync(timeoutMs: number): Promise<void> {
    await this.db.waitForFirstSync({ signal: AbortSignal.timeout(timeoutMs) });
    if (!this.db.currentStatus.hasSynced) throw new Error(`no first sync within ${timeoutMs} ms`);
  }

  goOffline(): Promise<void> {
    return this.db.disconnect();
  }

  goOnline(): Promise<void> {
    return this.db.connect(this.connector, { crudUploadThrottleMs: 10, retryDelayMs: 100 });
  }

  async close(): Promise<void> {
    await this.db.disconnectAndClear().catch(() => undefined);
    await this.db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { column, PowerSyncDatabase, Schema, Table, type AbstractPowerSyncDatabase, type PowerSyncBackendConnector } from "@powersync/node";
import type { RowPatch, SyncClient } from "./engine.ts";
import { issueToken } from "./jwt.ts";
import type { Row } from "./seed.ts";

/** Local schema. PowerSync adds the text id column itself. Dates arrive as text, numbers as integer/real. */
export const AppSchema = new Schema({
  db_row: new Table(
    {
      workspace_id: column.text,
      database_id: column.text,
      title: column.text,
      status: column.text,
      priority: column.integer,
      due_date: column.text,
      assignee: column.text,
      position: column.real,
    },
    { indexes: { view: ["status", "priority", "due_date", "position"] } },
  ),
  member: new Table({ workspace_id: column.text, user_id: column.text, role: column.text }),
  workspace: new Table({ name: column.text }),
});

export type PowerSyncOptions = { serviceUrl: string; writeUrl: string; fetchImpl?: typeof fetch };

/** Statuses the write server uses for "rejected for good": drop the write so it reverts locally. */
const REJECTED = new Set([400, 403, 422]);

export function makeConnector(userId: string, { serviceUrl, writeUrl, fetchImpl = fetch }: PowerSyncOptions): PowerSyncBackendConnector & { rejected: number } {
  const connector = {
    rejected: 0,
    async fetchCredentials() {
      return { endpoint: serviceUrl, token: issueToken(userId) };
    },
    async uploadData(db: AbstractPowerSyncDatabase) {
      const tx = await db.getNextCrudTransaction();
      if (!tx) return;
      const ops = tx.crud.map((c) => ({ op: c.op, table: c.table, id: c.id, data: c.opData }));
      const res = await fetchImpl(`${writeUrl}/upload`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${issueToken(userId)}` },
        body: JSON.stringify({ ops }),
      });
      if (res.ok) return tx.complete();
      if (REJECTED.has(res.status)) {
        connector.rejected += 1;
        return tx.complete();
      }
      // 401 and 5xx: keep the writes queued; PowerSync retries uploadData.
      throw new Error(`upload failed with ${res.status}; will retry`);
    },
  };
  return connector;
}

const COLUMNS = "id, workspace_id, database_id, title, status, priority, due_date, assignee, position";
const EDITABLE = ["title", "status", "priority", "due_date", "assignee", "position"] as const;

type RawRow = Omit<Row, "priority" | "position"> & { priority: number | string; position: number | string };
const toRow = (r: RawRow): Row => ({ ...r, priority: Number(r.priority), position: Number(r.position) });

export class PowerSyncClient implements SyncClient {
  readonly engine = "powersync";
  readonly userId: string;
  readonly db: PowerSyncDatabase;
  readonly connector: ReturnType<typeof makeConnector>;
  private readonly dir: string;

  private constructor(userId: string, db: PowerSyncDatabase, connector: ReturnType<typeof makeConnector>, dir: string) {
    this.userId = userId;
    this.db = db;
    this.connector = connector;
    this.dir = dir;
  }

  static async create(userId: string, options: PowerSyncOptions): Promise<PowerSyncClient> {
    const dir = mkdtempSync(join(tmpdir(), "ps-spike-"));
    const db = new PowerSyncDatabase({
      schema: AppSchema,
      // node:sqlite needs no native build; PowerSync calls it test-only, so numbers are indicative.
      // The file name must be unique per client: PowerSync serializes connect() by file name (not path),
      // so a second client with the same name blocks until the first disconnects.
      database: { dbFilename: `${userId}-${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } },
    });
    const connector = makeConnector(userId, options);
    await db.init();
    await db.connect(connector, { crudUploadThrottleMs: 10, retryDelayMs: 200 });
    return new PowerSyncClient(userId, db, connector, dir);
  }

  async waitForInitialSync(timeoutMs: number): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      await this.db.waitForFirstSync({ signal: controller.signal });
      if (controller.signal.aborted) throw new Error(`powersync: no first sync within ${timeoutMs} ms`);
    } finally {
      clearTimeout(timer);
    }
  }

  async allRows(): Promise<Row[]> {
    return (await this.db.getAll<RawRow>(`SELECT ${COLUMNS} FROM db_row`)).map(toRow);
  }

  async openHighPriority(): Promise<Row[]> {
    const rows = await this.db.getAll<RawRow>(
      `SELECT ${COLUMNS} FROM db_row
        WHERE status IN ('todo', 'doing') AND priority >= 2
        ORDER BY due_date IS NULL, due_date, position`,
    );
    return rows.map(toRow);
  }

  async updateRow(id: string, patch: RowPatch): Promise<void> {
    const cols = EDITABLE.filter((c) => c in patch);
    if (cols.length === 0) return;
    const result = await this.db.execute(`UPDATE db_row SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE id = ? RETURNING id`, [
      ...cols.map((c) => patch[c] ?? null),
      id,
    ]);
    if ((result.rows?.length ?? 0) === 0) throw new Error(`row ${id} isn't on this client`);
  }

  async goOffline(): Promise<void> {
    await this.db.disconnect();
  }

  async goOnline(): Promise<void> {
    await this.db.connect(this.connector, { crudUploadThrottleMs: 10, retryDelayMs: 200 });
  }

  async pendingWrites(): Promise<number> {
    return (await this.db.getUploadQueueStats()).count;
  }

  async close(): Promise<void> {
    await this.db.disconnectAndClear().catch(() => undefined);
    await this.db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

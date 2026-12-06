import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PowerSyncDatabase } from "@powersync/node";
import { issueToken } from "../jwt.ts";
import { contractConnector, type ContractConnector } from "./connector.ts";
import { PageSchema } from "./schema.ts";

/**
 * A device for M2's page model: PowerSync's Node client with the contract connector. Every local write
 * carries `_metadata` with a fresh opId, and deletes are written as `_deleted` updates so they carry it too.
 */
export type PageClientOptions = { serviceUrl: string; uploadUrl: string; now?: () => number; maxBadAttempts?: number };
export type LocalPage = { id: string; workspace_id: string; scope: string; parent_id: string | null; title: string; sort_key: string; trashed_at: string | null };

export class PageClient {
  readonly userId: string;
  readonly installId: string;
  readonly db: PowerSyncDatabase;
  readonly connector: ContractConnector;
  private readonly dir: string;
  private readonly now: () => number;

  private constructor(userId: string, installId: string, db: PowerSyncDatabase, connector: ContractConnector, dir: string, now: () => number) {
    this.userId = userId;
    this.installId = installId;
    this.db = db;
    this.connector = connector;
    this.dir = dir;
    this.now = now;
  }

  static async open(userId: string, { serviceUrl, uploadUrl, now = Date.now, maxBadAttempts }: PageClientOptions): Promise<PageClient> {
    const dir = mkdtempSync(join(tmpdir(), "ps-m2-"));
    const db = new PowerSyncDatabase({
      schema: PageSchema,
      database: { dbFilename: `${userId}-${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } },
    });
    await db.init();
    const installId = `install-${randomUUID()}`;
    const connector = contractConnector({ serviceUrl, uploadUrl, installId, token: () => issueToken(userId), ...(maxBadAttempts === undefined ? {} : { maxBadAttempts }) });
    const client = new PageClient(userId, installId, db, connector, dir, now);
    await client.goOnline();
    return client;
  }

  private metadata(): string {
    return JSON.stringify({ opId: randomUUID(), createdAt: this.now() });
  }

  async create(page: { id: string; workspace_id: string; parent_id?: string | null; title: string; sort_key: string; scope?: "workspace" | "private" }): Promise<void> {
    await this.db.execute("INSERT INTO page (id, workspace_id, scope, parent_id, title, sort_key, _metadata) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      page.id,
      page.workspace_id,
      page.scope ?? "workspace",
      page.parent_id ?? null,
      page.title,
      page.sort_key,
      this.metadata(),
    ]);
  }

  /** Update some columns of a page that is on this device; throws if it isn't. */
  async update(id: string, patch: Partial<Pick<LocalPage, "title" | "parent_id" | "sort_key" | "trashed_at">>): Promise<void> {
    const cols = Object.keys(patch) as (keyof typeof patch)[];
    if (cols.length === 0) throw new RangeError("nothing to update");
    const result = await this.db.execute(`UPDATE page SET ${cols.map((c) => `${c} = ?`).join(", ")}, _metadata = ? WHERE id = ? RETURNING id`, [
      ...cols.map((c) => patch[c] ?? null),
      this.metadata(),
      id,
    ]);
    if ((result.rows?.length ?? 0) === 0) throw new Error(`page ${id} isn't on this device`);
  }

  /** Delete from the trash: an update setting _deleted, so the delete carries its opId. */
  async remove(id: string): Promise<void> {
    await this.db.execute("UPDATE page SET _deleted = TRUE, _metadata = ? WHERE id = ?", [this.metadata(), id]);
  }

  pages(): Promise<LocalPage[]> {
    return this.db.getAll<LocalPage>("SELECT id, workspace_id, scope, parent_id, title, sort_key, trashed_at FROM page ORDER BY id");
  }

  async count(table: "page" | "guest_page" | "member" | "workspace"): Promise<number> {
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

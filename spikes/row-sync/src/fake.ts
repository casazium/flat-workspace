import type { Backend, RowPatch, SyncClient } from "./engine.ts";
import { openHighPriority, type Member, type Row } from "./seed.ts";

/**
 * A reference engine held in memory: correct by construction, so the scenarios can be tested before a
 * real engine is plugged in. The `faults` switch each scenario's failure on, to prove scenarios catch it.
 */
export type Faults = {
  /** Sync every workspace's rows, ignoring membership. */
  leak?: boolean;
  /** Return the view unsorted. */
  wrongSort?: boolean;
  /** Keep rows of a workspace after membership is removed. */
  ignoreRevocation?: boolean;
  /** Never send queued writes. */
  dropQueue?: boolean;
  /** Send writes even while offline. */
  writeWhileOffline?: boolean;
  /** Don't pick up server-side edits. */
  noLiveUpdates?: boolean;
};

export class FakeServer implements Backend {
  readonly rows = new Map<string, Row>();
  members: Member[];

  constructor(rows: readonly Row[], members: readonly Member[]) {
    for (const r of rows) this.rows.set(r.id, { ...r });
    this.members = members.map((m) => ({ ...m }));
  }

  workspacesOf(userId: string): Set<string> {
    return new Set(this.members.filter((m) => m.user_id === userId).map((m) => m.workspace_id));
  }

  async rowsVisibleTo(userId: string): Promise<Row[]> {
    const ws = this.workspacesOf(userId);
    return [...this.rows.values()].filter((r) => ws.has(r.workspace_id)).map((r) => ({ ...r }));
  }

  async row(id: string): Promise<Row | undefined> {
    const r = this.rows.get(id);
    return r ? { ...r } : undefined;
  }

  async removeMember(workspaceId: string, userId: string): Promise<void> {
    this.members = this.members.filter((m) => !(m.workspace_id === workspaceId && m.user_id === userId));
  }

  async addMember(workspaceId: string, userId: string): Promise<void> {
    if (!this.members.some((m) => m.workspace_id === workspaceId && m.user_id === userId)) {
      this.members.push({ workspace_id: workspaceId, user_id: userId, role: "member" });
    }
  }

  async updateRowDirect(id: string, patch: RowPatch): Promise<void> {
    this.apply(id, patch);
  }

  /** Server-side write path: last writer wins; writes to unknown rows are ignored. */
  apply(id: string, patch: RowPatch): void {
    const r = this.rows.get(id);
    if (r) this.rows.set(id, { ...r, ...patch });
  }
}

export class FakeClient implements SyncClient {
  readonly engine = "fake";
  private local = new Map<string, Row>();
  private queue: { id: string; patch: RowPatch }[] = [];
  private online = true;
  private closed = false;
  private readonly server: FakeServer;
  private readonly faults: Faults;
  readonly userId: string;

  constructor(server: FakeServer, userId: string, faults: Faults = {}) {
    this.server = server;
    this.userId = userId;
    this.faults = faults;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("client is closed");
  }

  /** Push queued writes, then pull what the user may read, keeping local unconfirmed edits on top. */
  private sync(): void {
    if (!this.online) return;
    if (!this.faults.dropQueue) {
      for (const w of this.queue) this.server.apply(w.id, w.patch);
      this.queue = [];
    }
    const visible = this.faults.leak ? new Set([...this.server.rows.values()].map((r) => r.workspace_id)) : this.server.workspacesOf(this.userId);
    const next = new Map<string, Row>();
    for (const r of this.server.rows.values()) {
      if (visible.has(r.workspace_id)) next.set(r.id, this.faults.noLiveUpdates && this.local.has(r.id) ? (this.local.get(r.id) as Row) : { ...r });
    }
    if (this.faults.ignoreRevocation) for (const [id, r] of this.local) if (!next.has(id)) next.set(id, r);
    for (const w of this.queue) {
      const r = next.get(w.id);
      if (r) next.set(w.id, { ...r, ...w.patch });
    }
    this.local = next;
  }

  async waitForInitialSync(): Promise<void> {
    this.assertOpen();
    this.sync();
  }

  async allRows(): Promise<Row[]> {
    this.assertOpen();
    this.sync();
    return [...this.local.values()].map((r) => ({ ...r }));
  }

  async openHighPriority(): Promise<Row[]> {
    const rows = await this.allRows();
    const view = openHighPriority(rows);
    return this.faults.wrongSort ? [...view].reverse() : view;
  }

  async updateRow(id: string, patch: RowPatch): Promise<void> {
    this.assertOpen();
    const r = this.local.get(id);
    if (!r) throw new Error(`row ${id} isn't on this client`);
    this.local.set(id, { ...r, ...patch });
    if (this.faults.writeWhileOffline) this.server.apply(id, patch);
    else this.queue.push({ id, patch });
    this.sync();
  }

  async goOffline(): Promise<void> {
    this.online = false;
  }

  async goOnline(): Promise<void> {
    this.online = true;
    this.sync();
  }

  async pendingWrites(): Promise<number> {
    this.sync();
    return this.queue.length;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

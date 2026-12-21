import { anchorsAt, decodeDoc, encodeDoc, jsonToYDoc } from "@workspace/editor";
import { openDrop } from "@workspace/import";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import { workspaceFolder } from "../attachments/files.ts";

/** What the export's tests share: a workspace written straight to the tables, and an archive opened to look inside. */

let n = 0;
export const unique = (prefix: string): string => `${prefix}_${process.pid.toString(36)}${++n}`;

export const paragraph = (id: string, text: string) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] });
export const docOf = (...content: unknown[]) => ({ type: "doc", content });

export class TestWorkspace {
  readonly pool: pg.Pool;
  readonly root: string;
  readonly id: string;
  constructor(pool: pg.Pool, root: string, id: string) {
    this.pool = pool;
    this.root = root;
    this.id = id;
  }

  static async create(pool: pg.Pool, root: string, name = "Acme"): Promise<TestWorkspace> {
    const id = unique("w_exp");
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [id, name]);
    return new TestWorkspace(pool, root, id);
  }

  async person(name: string, role: "owner" | "admin" | "member" | "guest" = "member"): Promise<string> {
    const id = unique("u_exp");
    await this.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', true)`, [id, name]);
    // A membership's name is copied from its person's profile by a trigger.
    await this.pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name", [id, name]);
    await this.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [this.id, id, role]);
    return id;
  }

  async page(title: string, { parent = null, owner = null, kind = "page", doc, trashed = false, sort = "a0" }: { parent?: string | null; owner?: string | null; kind?: "page" | "database" | "row"; doc?: unknown; trashed?: boolean; sort?: string } = {}): Promise<string> {
    const id = unique("pg_exp");
    await this.pool.query(
      `INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key, scope, owner_id, created_by, kind, trashed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9)`,
      [id, this.id, parent, title, sort, owner === null ? "workspace" : "private", owner, kind, trashed ? new Date() : null],
    );
    if (doc !== undefined) await this.body(id, encodeDoc(jsonToYDoc(doc)));
    return id;
  }

  async body(pageId: string, snapshot: Uint8Array): Promise<void> {
    await this.pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT (page_id) DO UPDATE SET snapshot = EXCLUDED.snapshot", [pageId, Buffer.from(snapshot)]);
  }

  /** An attachment on a page; its bytes on disk unless `missing`. */
  async file(pageId: string, name: string, text: string, { verdict, missing = false }: { verdict?: "clean" | "infected"; missing?: boolean } = {}): Promise<string> {
    const hash = createHash("sha256").update(text).digest("hex");
    const id = `a_${randomBytes(12).toString("hex")}`;
    await this.pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ($1, $2, $3, $4, $5, 'application/octet-stream', $6)", [id, this.id, pageId, hash, Buffer.byteLength(text), name]);
    if (verdict !== undefined) {
      await this.pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, scanned_at) VALUES ($1, $2, $3, $4, now())", [this.id, hash, verdict, verdict === "infected" ? "Test.Sig" : null]);
    }
    if (!missing) {
      const folder = join(this.root, "files", workspaceFolder(this.id));
      await mkdir(join(folder, hash.slice(0, 2)), { recursive: true });
      await writeFile(join(folder, hash.slice(0, 2), hash), text);
    }
    return id;
  }

  async property(databaseId: string, property: Record<string, unknown> & { id: string }, position = "a0"): Promise<void> {
    await this.pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) SELECT $1, $2, $3, scope, $4, $5 FROM app.page WHERE id = $2", [
      property.id, databaseId, this.id, position, { version: 0, deletedAt: null, ...property },
    ]);
  }

  async row(databaseId: string, title: string, cells: Record<string, unknown> = {}, more: { owner?: string; doc?: unknown; trashed?: boolean } = {}): Promise<string> {
    const id = await this.page(title, { parent: databaseId, kind: "row", ...more });
    await this.pool.query("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) SELECT $1, $2, $3, scope, $4 FROM app.page WHERE id = $1 ON CONFLICT (id) DO UPDATE SET cells = EXCLUDED.cells", [id, databaseId, this.id, cells]);
    return id;
  }

  async edge(databaseId: string, propertyId: string, from: string, to: string, id = unique("e_exp")): Promise<string> {
    await this.pool.query("INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) SELECT $1, $2, $3, scope, $4, $5, $6 FROM app.page WHERE id = $2", [id, databaseId, this.id, propertyId, from, to]);
    return id;
  }

  /** A thread with one comment, on the block's characters from `range`, or on the whole block. */
  async thread(pageId: string, blockId: string, author: string | null, text: string, range?: readonly [number, number]): Promise<string> {
    const id = unique("th_exp");
    let anchor: { start: string; end: string } | null = null;
    if (range !== undefined) {
      const { rows } = await this.pool.query<{ snapshot: Buffer }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
      const ydoc = decodeDoc(new Uint8Array(rows[0]!.snapshot));
      anchor = anchorsAt(ydoc, [{ blockId, start: range[0], end: range[1] }])[0]!;
      ydoc.destroy();
    }
    await this.pool.query("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, anchor_start, anchor_end, quote) SELECT $1, $2, $3, scope, $4, $5, $6, 'quoted' FROM app.page WHERE id = $2", [
      id, pageId, this.id, blockId, anchor?.start ?? null, anchor?.end ?? null,
    ]);
    await this.pool.query("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) SELECT $1, $2, $3, $4, scope, $5, $6 FROM app.page WHERE id = $3", [
      unique("cm_exp"), id, pageId, this.id, author, docOf({ type: "paragraph", content: [{ type: "text", text }] }),
    ]);
    return id;
  }
}

/** Every file in a ZIP, inflated, by its path. */
export async function unzipped(path: string): Promise<Map<string, Uint8Array>> {
  const { files, refused } = await openDrop([{ path: "export.zip", file: new Blob([await readFile(path)]) }]);
  if (refused.length > 0) throw new Error(`the archive was refused: ${JSON.stringify(refused)}`);
  return new Map(await Promise.all(files.map(async (f) => [f.path, await f.read(f.size)] as const)));
}

/** Everything in an archive as one text, paths included, to look for what must not be there. */
export const everything = (files: ReadonlyMap<string, Uint8Array>): string => [...files].map(([path, bytes]) => `${path}\n${new TextDecoder().decode(bytes)}`).join("\n");

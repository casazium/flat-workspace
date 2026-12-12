import { BODY } from "@workspace/editor";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import * as Y from "yjs";
import { DEV_SECRET, issueToken } from "@workspace/tokens";
import { createBody, load } from "./store.ts";
import { page, paragraph } from "./testkit.ts";

/** Helpers for integration tests against a real server and Postgres. */

export async function until(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Everything kept of a page's history, oldest first. */
export async function history(pool: pg.Pool, pageId: string) {
  const { rows } = await pool.query<{ id: string; taken_at: Date; expires_at: Date; kind: string; title: string | null; authors: string[]; note: unknown; snapshot: Buffer }>(
    "SELECT id, taken_at, expires_at, kind, title, authors, note, snapshot FROM page_bodies.page_history WHERE page_id = $1 ORDER BY taken_at",
    [pageId],
  );
  return rows.map((r) => ({ ...r, snapshot: new Uint8Array(r.snapshot) }));
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const WORKSPACE = "w_test";
/** A token for a user, signed with the development secret the test servers use. It names no workspace. */
export const token = (user = "alice", lifetimeS = 600, extra: { now?: number; secret?: string } = {}) =>
  issueToken({ sub: user, name: `User ${user}` }, { secret: extra.secret ?? DEV_SECRET, lifetimeS, ...(extra.now === undefined ? {} : { now: extra.now }) });

/** An account and its membership in a workspace (both created if needed); `removed` marks a member who left. */
export async function memberRow(pool: pg.Pool, userId: string, role: "owner" | "admin" | "member" | "guest", workspace = WORKSPACE, removed = false): Promise<void> {
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [workspace]);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, '', $1 || '@example.test', true) ON CONFLICT DO NOTHING`, [userId]);
  await pool.query(
    `INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = excluded.role, removed_at = excluded.removed_at`,
    [workspace, userId, role, removed],
  );
}

/** The page row a body belongs to, in a workspace (created if needed). */
export async function pageRow(pool: pg.Pool, id: string, workspace = WORKSPACE, trashed = false): Promise<void> {
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [workspace]);
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, trashed_at) VALUES ($1, $2, 'a', CASE WHEN $3 THEN now() END) ON CONFLICT DO NOTHING", [id, workspace, trashed]);
}
export const bodyText = (doc: Y.Doc) => doc.getXmlFragment(BODY).toString();

export async function newPage(pool: pg.Pool, blocks = 5): Promise<string> {
  const id = `page-${randomUUID()}`;
  await pageRow(pool, id);
  await createBody(pool, id, Y.encodeStateAsUpdate(page(blocks)));
  return id;
}

/** What Postgres holds for the page right now, as text. */
export async function storedText(pool: pg.Pool, id: string): Promise<string> {
  const { snapshot, updates } = await load(pool, id);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, snapshot);
  for (const u of updates) Y.applyUpdate(doc, u);
  const text = bodyText(doc);
  doc.destroy();
  return text;
}

export const addParagraph = (doc: Y.Doc, id: string, origin?: unknown) =>
  doc.transact(() => doc.getXmlFragment(BODY).insert(0, [paragraph(id, `text of ${id}`)]), origin);

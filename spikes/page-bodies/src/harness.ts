import { BODY } from "@workspace/editor";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import * as Y from "yjs";
import { issueToken } from "./jwt.ts";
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

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const token = (user = "alice", lifetimeS = 600) => issueToken(user, { lifetimeS });
export const bodyText = (doc: Y.Doc) => doc.getXmlFragment(BODY).toString();

export async function newPage(pool: pg.Pool, blocks = 5): Promise<string> {
  const id = `page-${randomUUID()}`;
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

import { loadPageAccess } from "@workspace/db/access";
import { excerpt, mentionLabel, recipients } from "@workspace/notify";
import type pg from "pg";
import * as Y from "yjs";
import { checkEpoch } from "./store.ts";

/**
 * The people a page mentions, and telling them (docs/design/m5-comments.md, "Mentions in page bodies"; M5 PR 2). The
 * page service looks once a page has been quiet, never on a keystroke, and tells a person of a mention written since it
 * last looked by someone it can name. Nothing here trusts what a client says: the mention is read from the page, and its
 * author from who sent it (authors.ts).
 */
export type Mention = {
  client: number;
  clock: number;
  userId: string;
  /** The nearest block around it with an id, which its notification opens. */
  blockId: string | null;
  /** The text around it, with each mention as `label` words it. */
  text: (label: (kind: string, targetId: string) => string) => string;
};

/** Postgres holds none in text: one here would fail the whole page's look, again and again (M5's review). */
const NUL = "\u0000";
const isMention = (node: Y.XmlElement): boolean => node.nodeName === "mention";

function textAround(parent: Y.XmlElement | Y.XmlFragment, label: (kind: string, targetId: string) => string): string {
  let text = "";
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) for (const op of child.toDelta() as Array<{ insert?: unknown }>) text += typeof op.insert === "string" ? op.insert : " ";
    else if (child instanceof Y.XmlElement && isMention(child)) text += `@${label(String(child.getAttribute("kind")), String(child.getAttribute("targetId")))}`;
    else text += " ";
  }
  return text;
}

/** Every mention of a person in the body, in document order. */
export function mentionsIn(body: Y.XmlFragment): Mention[] {
  const found: Mention[] = [];
  const walk = (parent: Y.XmlElement | Y.XmlFragment, block: string | null) => {
    for (let child = parent.firstChild; child !== null && child !== undefined; child = child.nextSibling) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (!isMention(child)) {
        const id: unknown = child.getAttribute("id");
        walk(child, typeof id === "string" && id !== "" && !id.includes(NUL) ? id : block);
        continue;
      }
      const item = child._item;
      const userId = String(child.getAttribute("targetId"));
      if (item === null || child.getAttribute("kind") !== "user" || userId.includes(NUL)) continue;
      found.push({ client: item.id.client, clock: item.id.clock, userId, blockId: block, text: (label) => textAround(parent, label) });
    }
  };
  walk(body, null);
  return found;
}

const key = (m: { client: number; clock: number }) => `${m.client}:${m.clock}`;
type Row = { client_id: string; clock: string; user_id: string };

/**
 * Compares the page's mentions with those recorded and stores the difference, telling people newly mentioned. `seen`:
 * the page's mentions now; `authorOf`: who sent an item. Throws Fenced if this process no longer holds the page.
 *
 * An editor may replace a mention's item without anyone mentioning anyone: a block moved, or its text rewritten. So a
 * new item tells its person only if no other mention of them went at the same time, and not while an unread
 * notification for the same block is waiting. Someone no longer mentioned at all loses the unread ones.
 */
export async function recordMentions(pool: pg.Pool, pageId: string, epoch: number, seen: readonly Mention[], authorOf: (client: number, clock: number) => string | null): Promise<{ told: number }> {
  const stored = await pool.query<Row>("SELECT client_id, clock, user_id FROM app.page_mention WHERE page_id = $1", [pageId]);
  const same = (rows: readonly Row[]) => rows.length === seen.length && new Set([...rows.map((r) => `${r.client_id}:${r.clock}`), ...seen.map(key)]).size === seen.length;
  // Nearly every look finds nothing new, and takes no lock.
  if (same(stored.rows)) return { told: 0 };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const told = await inTransaction(client, pageId, epoch, seen, authorOf);
    await client.query("COMMIT");
    client.release();
    return { told };
  } catch (error) {
    const broken = await client.query("ROLLBACK").then(
      () => undefined,
      (e: Error) => e,
    );
    client.release(broken);
    throw error;
  }
}

async function inTransaction(db: pg.PoolClient, pageId: string, epoch: number, seen: readonly Mention[], authorOf: (client: number, clock: number) => string | null): Promise<number> {
  const found = await db.query<{ workspace_id: string }>("SELECT workspace_id FROM app.page WHERE id = $1", [pageId]);
  const workspace = found.rows[0]?.workspace_id;
  if (workspace === undefined) return 0;
  // Uploads change access under this lock, so nobody loses the page between being checked and being told. Before the
  // page's own lock, the order a deletion takes them in.
  await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('fw_access:' || $1, 0))", [workspace]);
  await checkEpoch(db, pageId, epoch, "SHARE");

  const { rows } = await db.query<Row>("SELECT client_id, clock, user_id FROM app.page_mention WHERE page_id = $1", [pageId]);
  const before = new Set(rows.map((r) => `${r.client_id}:${r.clock}`));
  const now = new Set(seen.map(key));
  const gone = rows.filter((r) => !now.has(`${r.client_id}:${r.clock}`));
  const added = seen.filter((m) => !before.has(key(m)));
  if (gone.length > 0) {
    await db.query("DELETE FROM app.page_mention m USING unnest($2::bigint[], $3::bigint[]) AS g(c, k) WHERE m.page_id = $1 AND m.client_id = g.c AND m.clock = g.k", [pageId, gone.map((r) => r.client_id), gone.map((r) => r.clock)]);
    const still = new Set(seen.map((m) => m.userId));
    const dropped = [...new Set(gone.map((r) => r.user_id))].filter((id) => !still.has(id));
    if (dropped.length > 0) await db.query("DELETE FROM app.notification WHERE page_id = $1 AND kind = 'mention' AND read_at IS NULL AND user_id = ANY($2)", [pageId, dropped]);
  }
  if (added.length === 0) return 0;
  await db.query("INSERT INTO app.page_mention (page_id, client_id, clock, block_id, user_id, author_id) SELECT $1, * FROM unnest($2::bigint[], $3::bigint[], $4::text[], $5::text[], $6::text[])", [
    pageId,
    added.map((m) => m.client),
    added.map((m) => m.clock),
    added.map((m) => m.blockId),
    added.map((m) => m.userId),
    added.map((m) => authorOf(m.client, m.clock)),
  ]);

  // Items that only replaced another mention of the same person aren't news.
  const replaced = new Map<string, number>();
  for (const r of gone) replaced.set(r.user_id, (replaced.get(r.user_id) ?? 0) + 1);
  const fresh = added.filter((m) => {
    const left = replaced.get(m.userId) ?? 0;
    if (left > 0) replaced.set(m.userId, left - 1);
    return left === 0 && authorOf(m.client, m.clock) !== null;
  });
  if (fresh.length === 0) return 0;

  const readers = new Map<string, boolean>();
  for (const id of new Set(fresh.map((m) => m.userId))) readers.set(id, (await loadPageAccess(db, id, pageId)) !== "none");
  const members = await db.query<{ user_id: string; name: string | null; role: string }>("SELECT user_id, name, role FROM app.workspace_member WHERE workspace_id = $1 AND removed_at IS NULL", [workspace]);
  const people = new Map(members.rows.map((m) => [m.user_id, m]));
  let told = 0;
  for (const m of fresh) {
    const actor = authorOf(m.client, m.clock) as string;
    for (const to of recipients({ kind: "mention", actor, mentioned: [m.userId] }, (id) => readers.get(id) === true)) {
      // A guest isn't told of other guests (M2, decision 7), by name or in an excerpt.
      const nameOf = (id: string) => (people.get(to.userId)?.role === "guest" && id !== to.userId && people.get(id)?.role === "guest" ? undefined : (people.get(id)?.name ?? undefined));
      const put = await db.query(
        `INSERT INTO app.notification (user_id, workspace_id, page_id, kind, block_id, actor_id, excerpt)
         SELECT $1, $2, $3, $4, $5, (SELECT id FROM auth."user" WHERE id = $6), $7
         WHERE NOT EXISTS (SELECT 1 FROM app.notification n WHERE n.user_id = $1 AND n.page_id = $3 AND n.kind = 'mention' AND n.read_at IS NULL AND n.block_id IS NOT DISTINCT FROM $5)`,
        [to.userId, workspace, pageId, to.kind, m.blockId, actor, excerpt(m.text(mentionLabel(nameOf)))],
      );
      told += put.rowCount ?? 0;
    }
  }
  return told;
}

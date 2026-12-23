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
  /** The item that names the person: written with the mention, or later by whoever put someone else in its place. */
  named: { client: number; clock: number };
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
      const named = child._map.get("targetId")?.id;
      const userId = String(child.getAttribute("targetId"));
      if (item === null || named === undefined || child.getAttribute("kind") !== "user" || userId.includes(NUL)) continue;
      found.push({ client: item.id.client, clock: item.id.clock, userId, named: { client: named.client, clock: named.clock }, blockId: block, text: (label) => textAround(parent, label) });
    }
  };
  walk(body, null);
  return found;
}

/** A mention of a person. An editor may put another person in the same item, which is then another mention. */
const key = (m: Mention) => `${m.client}:${m.clock}:${m.userId}`;
type Row = { client_id: string; clock: string; user_id: string; block_id: string | null };
const rowKey = (r: Row) => `${r.client_id}:${r.clock}:${r.user_id}`;
/** A person in a block, which has one unread notification at most. */
const spot = (userId: string, blockId: string | null) => JSON.stringify([userId, blockId]);

const STORED = "SELECT client_id, clock, user_id, block_id FROM app.page_mention WHERE page_id = $1";
type Unread = { id: string; user_id: string; block_id: string | null; excerpt: string };
const UNREAD = "SELECT id, user_id, block_id, excerpt FROM app.notification WHERE page_id = $1 AND kind = 'mention' AND read_at IS NULL ORDER BY created_at, id";

/** What a mention's notification says to the person it's for. */
type Words = (m: Mention, reader: string) => string;

async function wordsFor(db: pg.Pool | pg.PoolClient, pageId: string, seen: readonly Mention[], readers: readonly string[]): Promise<Words> {
  const { rows } = await db.query<{ user_id: string; name: string | null; role: string }>(
    "SELECT m.user_id, m.name, m.role FROM app.workspace_member m JOIN app.page p ON p.workspace_id = m.workspace_id WHERE p.id = $1 AND m.removed_at IS NULL AND m.user_id = ANY($2)",
    [pageId, [...new Set([...seen.map((m) => m.userId), ...readers])]],
  );
  const people = new Map(rows.map((m) => [m.user_id, m]));
  return (m, reader) => {
    // A guest isn't told of other guests (M2, decision 7), by name or in an excerpt.
    const nameOf = (id: string) => (people.get(reader)?.role === "guest" && id !== reader && people.get(id)?.role === "guest" ? undefined : (people.get(id)?.name ?? undefined));
    // As Postgres gives it back: half a character compared with what it stored would never match.
    return excerpt(m.text(mentionLabel(nameOf))).toWellFormed();
  };
}

function bySpot(seen: readonly Mention[]): Map<string, Mention[]> {
  const at = new Map<string, Mention[]>();
  for (const m of seen) {
    const s = spot(m.userId, m.blockId);
    const there = at.get(s);
    if (there === undefined) at.set(s, [m]);
    else there.push(m);
  }
  return at;
}

/** What an unread notification should say now that the page says something else; undefined while it still holds. */
function reworded(note: Unread, there: readonly Mention[], words: Words): string | undefined {
  const texts = there.map((m) => words(m, note.user_id));
  return texts.includes(note.excerpt) ? undefined : texts[0];
}

/**
 * Compares the page's mentions with those recorded and stores the difference, telling people newly mentioned. `seen`:
 * the page's mentions now; `authorOf`: who sent an item. Throws Fenced if this process no longer holds the page.
 *
 * An editor may replace a mention's item without anyone mentioning anyone: a block moved, or its text rewritten. So a
 * new item tells its person only if no other mention of them went at the same time, and not while an unread
 * notification for the same block is waiting. Someone no longer mentioned at all loses the unread ones.
 *
 * An unread notification follows the page (decision 0135): its excerpt is the text around the mention now, it goes with
 * a mention that moved to another block, and it goes when its mention does. That is never news: nobody is told again.
 */
export async function recordMentions(pool: pg.Pool, pageId: string, epoch: number, seen: readonly Mention[], authorOf: (client: number, clock: number) => string | null): Promise<{ told: number }> {
  const { rows: stored } = await pool.query<Row>(STORED, [pageId]);
  // Nearly every look finds nothing to do, and takes no lock.
  if (stored.length === 0 && seen.length === 0) return { told: 0 };
  const blocks = new Map(stored.map((r) => [rowKey(r), r.block_id]));
  if (stored.length === seen.length && seen.every((m) => blocks.get(key(m)) === m.blockId) && !(await outdated(pool, pageId, seen))) return { told: 0 };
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

/** Whether an unread notification says something its block no longer does. */
async function outdated(pool: pg.Pool, pageId: string, seen: readonly Mention[]): Promise<boolean> {
  const at = bySpot(seen);
  const { rows } = await pool.query<Unread>(UNREAD, [pageId]);
  const notes = rows.filter((n) => at.has(spot(n.user_id, n.block_id)));
  if (notes.length === 0) return false;
  const words = await wordsFor(pool, pageId, seen, notes.map((n) => n.user_id));
  return notes.some((n) => reworded(n, at.get(spot(n.user_id, n.block_id))!, words) !== undefined);
}

/**
 * Brings the page's unread notifications up to date. `before`: the mentions as last recorded; `replacements`: the new
 * items that took the place of others. One whose mention had already gone before this look is left alone, as one marked
 * unread again after its mention went is.
 */
async function follow(db: pg.PoolClient, pageId: string, seen: readonly Mention[], before: readonly Row[], replacements: readonly Mention[]): Promise<void> {
  // One that is locked is being marked read, or deleted, and is then no longer ours to change.
  const { rows: notes } = await db.query<Unread>(`${UNREAD} FOR UPDATE SKIP LOCKED`, [pageId]);
  if (notes.length === 0) return;
  const at = bySpot(seen);
  const words = await wordsFor(db, pageId, seen, notes.map((n) => n.user_id));
  const taken = new Set(notes.map((n) => spot(n.user_id, n.block_id)));
  const changed: Unread[] = [];
  const ended: string[] = [];
  for (const n of notes) {
    const there = at.get(spot(n.user_id, n.block_id));
    if (there !== undefined) {
      const text = reworded(n, there, words);
      if (text !== undefined) changed.push({ ...n, excerpt: text });
      continue;
    }
    const was = new Set(before.filter((r) => r.user_id === n.user_id && r.block_id === n.block_id).map(rowKey));
    if (was.size === 0) continue;
    const to = [...seen.filter((m) => was.has(key(m))), ...replacements].find((m) => m.userId === n.user_id && !taken.has(spot(m.userId, m.blockId)));
    if (to === undefined) {
      ended.push(n.id);
      continue;
    }
    taken.add(spot(to.userId, to.blockId));
    changed.push({ ...n, block_id: to.blockId, excerpt: words(to, n.user_id) });
  }
  if (changed.length > 0) {
    await db.query("UPDATE app.notification n SET block_id = t.b, excerpt = t.e FROM unnest($1::text[], $2::text[], $3::text[]) AS t(i, b, e) WHERE n.id = t.i", [changed.map((n) => n.id), changed.map((n) => n.block_id), changed.map((n) => n.excerpt)]);
  }
  if (ended.length > 0) await db.query("DELETE FROM app.notification WHERE id = ANY($1)", [ended]);
}

async function inTransaction(db: pg.PoolClient, pageId: string, epoch: number, seen: readonly Mention[], authorOf: (client: number, clock: number) => string | null): Promise<number> {
  const found = await db.query<{ workspace_id: string }>("SELECT workspace_id FROM app.page WHERE id = $1", [pageId]);
  const workspace = found.rows[0]?.workspace_id;
  if (workspace === undefined) return 0;
  // Uploads change access under this lock, so nobody loses the page between being checked and being told. Before the
  // page's own lock, the order a deletion takes them in.
  await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('fw_access:' || $1, 0))", [workspace]);
  await checkEpoch(db, pageId, epoch, "SHARE");

  const { rows } = await db.query<Row>(STORED, [pageId]);
  const before = new Map(rows.map((r) => [rowKey(r), r.block_id]));
  const now = new Set(seen.map(key));
  const gone = rows.filter((r) => !now.has(rowKey(r)));
  const added = seen.filter((m) => !before.has(key(m)));
  // An editor may give an element another id and keep what's in it, as when a paragraph is split before the mention.
  const moved = seen.filter((m) => before.has(key(m)) && before.get(key(m)) !== m.blockId);
  if (moved.length > 0) {
    await db.query("UPDATE app.page_mention m SET block_id = t.b FROM unnest($2::bigint[], $3::bigint[], $4::text[]) AS t(c, k, b) WHERE m.page_id = $1 AND m.client_id = t.c AND m.clock = t.k", [pageId, moved.map((m) => m.client), moved.map((m) => m.clock), moved.map((m) => m.blockId)]);
  }
  if (gone.length > 0) {
    await db.query("DELETE FROM app.page_mention m USING unnest($2::bigint[], $3::bigint[]) AS g(c, k) WHERE m.page_id = $1 AND m.client_id = g.c AND m.clock = g.k", [pageId, gone.map((r) => r.client_id), gone.map((r) => r.clock)]);
    const still = new Set(seen.map((m) => m.userId));
    const dropped = [...new Set(gone.map((r) => r.user_id))].filter((id) => !still.has(id));
    if (dropped.length > 0) await db.query("DELETE FROM app.notification WHERE page_id = $1 AND kind = 'mention' AND read_at IS NULL AND user_id = ANY($2)", [pageId, dropped]);
  }
  // Items that only replaced another mention of the same person aren't news.
  const replaced = new Map<string, number>();
  for (const r of gone) replaced.set(r.user_id, (replaced.get(r.user_id) ?? 0) + 1);
  const replacements = new Set<Mention>();
  for (const m of added) {
    const left = replaced.get(m.userId) ?? 0;
    if (left === 0) continue;
    replaced.set(m.userId, left - 1);
    replacements.add(m);
  }
  await follow(db, pageId, seen, rows, [...replacements]);
  if (added.length === 0) return 0;
  await db.query("INSERT INTO app.page_mention (page_id, client_id, clock, block_id, user_id, author_id) SELECT $1, * FROM unnest($2::bigint[], $3::bigint[], $4::text[], $5::text[], $6::text[])", [
    pageId,
    added.map((m) => m.client),
    added.map((m) => m.clock),
    added.map((m) => m.blockId),
    added.map((m) => m.userId),
    added.map((m) => authorOf(m.named.client, m.named.clock)),
  ]);
  const fresh = added.filter((m) => !replacements.has(m) && authorOf(m.named.client, m.named.clock) !== null);
  if (fresh.length === 0) return 0;

  const readers = new Map<string, boolean>();
  for (const id of new Set(fresh.map((m) => m.userId))) readers.set(id, (await loadPageAccess(db, id, pageId)) !== "none");
  const words = await wordsFor(db, pageId, seen, []);
  let told = 0;
  for (const m of fresh) {
    const actor = authorOf(m.named.client, m.named.clock) as string;
    for (const to of recipients({ kind: "mention", actor, mentioned: [m.userId] }, (id) => readers.get(id) === true)) {
      const put = await db.query(
        `INSERT INTO app.notification (user_id, workspace_id, page_id, kind, block_id, actor_id, excerpt)
         SELECT $1, $2, $3, $4, $5, (SELECT id FROM auth."user" WHERE id = $6), $7
         WHERE NOT EXISTS (SELECT 1 FROM app.notification n WHERE n.user_id = $1 AND n.page_id = $3 AND n.kind = 'mention' AND n.read_at IS NULL AND n.block_id IS NOT DISTINCT FROM $5)`,
        [to.userId, workspace, pageId, to.kind, m.blockId, actor, words(m, to.userId)],
      );
      told += put.rowCount ?? 0;
    }
  }
  return told;
}

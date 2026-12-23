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
  /** The items that make it a mention of this person: the one that names them, the one that says it's a person, and its own. */
  written: { named: ItemId; kind: ItemId; self: ItemId };
  /** The nearest block around it with an id, which its notification opens. */
  blockId: string | null;
  /** The text around it as it was when the page was read, with each mention as `label` words it. One function a line, shared by the mentions on it. */
  text: Line;
};
type ItemId = { client: number; clock: number };
type Label = (kind: string, targetId: string) => string;
type Line = (label: Label) => string;
type AuthorOf = (client: number, clock: number) => string | null;

/** Postgres holds none in text: one here would fail the whole page's look, again and again (M5's review). */
const NUL = "\u0000";
const isMention = (node: Y.XmlElement): boolean => node.nodeName === "mention";

/** Reads a line now, to be worded later: the page may change, or lose the line, while the database is asked. */
function lineOf(parent: Y.XmlElement | Y.XmlFragment): Line {
  const parts: Array<string | { kind: string; targetId: string }> = [];
  for (const child of parent.toArray()) {
    if (child instanceof Y.XmlText) for (const op of child.toDelta() as Array<{ insert?: unknown }>) parts.push(typeof op.insert === "string" ? op.insert : " ");
    else if (child instanceof Y.XmlElement && isMention(child)) parts.push({ kind: String(child.getAttribute("kind")), targetId: String(child.getAttribute("targetId")) });
    else parts.push(" ");
  }
  return (label) => parts.map((p) => (typeof p === "string" ? p : `@${label(p.kind, p.targetId)}`)).join("");
}

/** Every mention of a person in the body, in document order. */
export function mentionsIn(body: Y.XmlFragment): Mention[] {
  const found: Mention[] = [];
  const walk = (parent: Y.XmlElement | Y.XmlFragment, block: string | null) => {
    let line: Line | undefined;
    for (let child = parent.firstChild; child !== null && child !== undefined; child = child.nextSibling) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (!isMention(child)) {
        const id: unknown = child.getAttribute("id");
        walk(child, typeof id === "string" && id !== "" && !id.includes(NUL) ? id : block);
        continue;
      }
      const self = child._item?.id;
      const named = child._map.get("targetId")?.id;
      const kind = child._map.get("kind")?.id;
      const userId = String(child.getAttribute("targetId"));
      if (self === undefined || named === undefined || kind === undefined || child.getAttribute("kind") !== "user" || userId.includes(NUL)) continue;
      line ??= lineOf(parent);
      found.push({ client: self.client, clock: self.clock, userId, written: { named, kind, self }, blockId: block, text: line });
    }
  };
  walk(body, null);
  return found;
}

/** Who mentioned them: whoever wrote the mention, or whoever since made it one of this person. */
function writerOf({ written: { named, kind, self } }: Mention, authorOf: AuthorOf): string | null {
  const by = authorOf(self.client, self.clock);
  for (const id of [named, kind]) {
    const other = authorOf(id.client, id.clock);
    if (other !== by) return other;
  }
  return by;
}

/** A mention of a person. An editor may put another person in the same item, which is then another mention. */
const key = (m: Mention) => `${m.client}:${m.clock}:${m.userId}`;
type Row = { client_id: string; clock: string; user_id: string; block_id: string | null };
const rowKey = (r: Row) => `${r.client_id}:${r.clock}:${r.user_id}`;
/** A person in a block, which has one unread notification at most. */
const spot = (userId: string, blockId: string | null) => JSON.stringify([userId, blockId]);
const spotOf = (m: Mention) => spot(m.userId, m.blockId);
const spotOfRow = (r: { user_id: string; block_id: string | null }) => spot(r.user_id, r.block_id);

function groupBy<T>(all: Iterable<T>, by: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of all) {
    const k = by(item);
    const group = groups.get(k);
    if (group === undefined) groups.set(k, [item]);
    else group.push(item);
  }
  return groups;
}

const STORED = "SELECT client_id, clock, user_id, block_id FROM app.page_mention WHERE page_id = $1";
type Unread = { id: string; user_id: string; block_id: string | null; actor_id: string | null; excerpt: string };
const READ = "SELECT id, user_id, block_id, actor_id, excerpt FROM app.notification WHERE page_id = $1 AND kind = 'mention' AND read_at IS NOT NULL ORDER BY created_at, id";
const UNREAD = "SELECT id, user_id, block_id, actor_id, excerpt FROM app.notification WHERE page_id = $1 AND kind = 'mention' AND read_at IS NULL ORDER BY created_at, id";
/** Less than the second Postgres waits before it looks for a deadlock, so that it is the look that gives way, not someone's upload. */
export const LOCK_WAIT_MS = 500;

/** What a mention's notification says to the person it's for. */
type Words = (m: Mention, reader: string) => string;

async function wordsFor(db: pg.Pool | pg.PoolClient, pageId: string, seen: readonly Mention[]): Promise<Words> {
  const { rows } = await db.query<{ user_id: string; name: string | null; role: string }>(
    "SELECT m.user_id, m.name, m.role FROM app.workspace_member m JOIN app.page p ON p.workspace_id = m.workspace_id WHERE p.id = $1 AND m.removed_at IS NULL AND m.user_id = ANY($2)",
    [pageId, [...new Set(seen.map((m) => m.userId))]],
  );
  const people = new Map(rows.map((m) => [m.user_id, m]));
  const said = new Map<Line, Map<string, string>>();
  return ({ text }, reader) => {
    let line = said.get(text);
    if (line === undefined) said.set(text, (line = new Map()));
    let words = line.get(reader);
    if (words === undefined) {
      // A guest isn't told of other guests (M2, decision 7), by name or in an excerpt.
      const nameOf = (id: string) => (people.get(reader)?.role === "guest" && id !== reader && people.get(id)?.role === "guest" ? undefined : (people.get(id)?.name ?? undefined));
      // As Postgres gives it back: half a character compared with what it stored would never match.
      line.set(reader, (words = excerpt(text(mentionLabel(nameOf))).toWellFormed()));
    }
    return words;
  };
}

/** What a notification should say of a block that mentions its person: what it says, if a line there still does, or else the first line that mentions them. */
function reworded(note: Unread, there: readonly Mention[], words: Words): string {
  return there.some((m) => words(m, note.user_id) === note.excerpt) ? note.excerpt : words(there[0]!, note.user_id);
}

/**
 * Compares the page's mentions with those recorded and stores the difference, telling people newly mentioned. `seen`:
 * the page's mentions now; `authorOf`: who sent an item. Throws Fenced if this process no longer holds the page.
 *
 * An editor may replace a mention's item without anyone mentioning anyone: a block moved, or its text rewritten. So a
 * new item tells its person only if no other mention of them went at the same time, and not while an unread
 * notification for the same block is waiting. Someone no longer mentioned at all loses the unread ones.
 *
 * An unread notification follows the page (decision 0135): it says what the line says now, goes with a mention that
 * moved to another block, and quotes nothing once its mention has gone. That is never news: nobody is told again.
 */
export async function recordMentions(pool: pg.Pool, pageId: string, epoch: number, seen: readonly Mention[], authorOf: AuthorOf): Promise<{ told: number }> {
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
  const { rows: notes } = await pool.query<Unread>(UNREAD, [pageId]);
  if (notes.length === 0) return false;
  const at = groupBy(seen, spotOf);
  const words = await wordsFor(pool, pageId, seen);
  return notes.some((n) => {
    const there = at.get(spotOfRow(n));
    return there !== undefined && reworded(n, there, words) !== n.excerpt;
  });
}

/** What changed since the last look: `before` as recorded then, `gone` from it, and `added` to the page. */
type Change = { seen: readonly Mention[]; before: readonly Row[]; gone: readonly Row[]; added: readonly Mention[]; authorOf: AuthorOf };

/**
 * Brings the page's unread notifications up to date, and returns the added mentions that aren't news, because they took
 * another's place. An editor's items don't say which took whose: it reuses them across blocks. So, for each person: what
 * is in a block that already mentioned them is that block's; then a notification goes with its own item, or to a line
 * that says what it says, or to one its own people wrote; and what is left over is matched in the page's order.
 */
async function follow(db: pg.PoolClient, pageId: string, { seen, before, gone, added, authorOf }: Change): Promise<Set<Mention>> {
  const at = groupBy(seen, spotOf);
  const was = groupBy(before, spotOfRow);
  const isNew = new Set(added);
  /** Whether a block mentions someone more than it did. If not, an item that turns up there is that block's own, reused by the editor. */
  const grew = (m: Mention) => at.get(spotOf(m))!.length > (was.get(spotOf(m))?.length ?? 0);
  const recordedIn = new Map(before.map((r) => [rowKey(r), r.block_id]));
  const moved = seen.filter((m) => !isNew.has(m) && recordedIn.get(key(m)) !== m.blockId);

  const replacements = new Set<Mention>();
  /** Mentions of each person that went, with nothing in their place yet. */
  const went = new Map([...groupBy(gone, (r) => r.user_id)].map(([id, all]) => [id, all.length]));
  const someWent = (userId: string) => (went.get(userId) ?? 0) > 0;
  const accountFor = (userId: string) => went.set(userId, went.get(userId)! - 1);
  const replaces = (m: Mention) => {
    replacements.add(m);
    accountFor(m.userId);
  };
  /** The same line as before, even if no item went: the editor may have put its own to use elsewhere. */
  const stands = (m: Mention) => {
    if (!isNew.has(m) || replacements.has(m)) return;
    replacements.add(m);
    if (someWent(m.userId)) accountFor(m.userId);
  };
  // A block has room for as many as it had. An item it kept is one of them, and one that moved on to a block with more takes its room along.
  const room = new Map([...was].map(([s, all]) => [s, all.length]));
  const fill = (s: string) => room.set(s, (room.get(s) ?? 0) - 1);
  for (const m of seen) if (!isNew.has(m)) fill(spotOf(m));
  for (const m of moved) if (grew(m)) fill(spot(m.userId, recordedIn.get(key(m))!));
  for (const m of added) {
    if ((room.get(spotOf(m)) ?? 0) <= 0 || !someWent(m.userId)) continue;
    fill(spotOf(m));
    replaces(m);
  }

  const { rows: notes } = await db.query<Unread>(UNREAD, [pageId]);
  /** Those read whose mentions the page still had at the last look. What they say isn't news either. */
  const read = added.length === 0 ? [] : (await db.query<Unread>(READ, [pageId])).rows.filter((n) => was.has(spotOfRow(n)));
  if (notes.length > 0 || read.length > 0) {
    const words = await wordsFor(db, pageId, seen);
    const elsewhere = groupBy(added.filter((m) => !replacements.has(m)), (m) => m.userId);
    /** Whether a mention may stand for a notification: its author wrote it, or its reader or the server put it there. */
    const itsOwn = (n: Unread, m: Mention) => [null, n.actor_id, n.user_id].includes(writerOf(m, authorOf));
    const changed: Unread[] = [];
    const ended: string[] = [];
    const taken = new Set<string>();
    const say = (n: Unread, blockId: string | null, text: string) => {
      if (blockId !== n.block_id || text !== n.excerpt) changed.push({ ...n, block_id: blockId, excerpt: text });
    };
    /** One a person a block: where another is waiting, this one has nothing to add. */
    const move = (n: Unread, m: Mention) => {
      if (taken.has(spotOf(m))) return void ended.push(n.id);
      taken.add(spotOf(m));
      say(n, m.blockId, words(m, n.user_id));
    };

    /** A mention in the notification's own block, on a line that says what it says. */
    const standing = (n: Unread) => at.get(spotOfRow(n))?.find((m) => words(m, n.user_id) === n.excerpt);

    const movedByKey = new Map(moved.map((m) => [key(m), m]));
    const homeless: Array<{ n: Unread; own: Mention | undefined }> = [];
    /** Those whose mention had gone before this look. */
    const empty: Unread[] = [];
    for (const n of notes) {
      const recorded = was.get(spotOfRow(n));
      if (recorded === undefined) {
        empty.push(n);
        continue;
      }
      const there = at.get(spotOfRow(n));
      const same = standing(n);
      if (same !== undefined) {
        stands(same);
        taken.add(spotOfRow(n));
        continue;
      }
      const own = recorded.map((r) => movedByKey.get(rowKey(r))).find((m) => m !== undefined && grew(m));
      if (there === undefined || (own !== undefined && there.every((m) => isNew.has(m) && !replacements.has(m)))) homeless.push({ n, own });
      else {
        taken.add(spotOfRow(n));
        say(n, n.block_id, reworded(n, there, words));
      }
    }
    const lost: Unread[] = [];
    for (const { n, own } of homeless) {
      if (own !== undefined) move(n, own);
      else lost.push(n);
    }
    // By what they say, all of them before any other way, so that nobody's words become another's.
    const strayed: Unread[] = [];
    for (const n of read) {
      const same = standing(n);
      if (same !== undefined) stands(same);
      // Its line may only have been edited since it was read, and then the same words elsewhere are someone's new ones.
      else if ((at.get(spotOfRow(n))?.length ?? 0) < was.get(spotOfRow(n))!.length) strayed.push(n);
    }
    const saying = new Map<string, Mention[]>();
    for (const id of new Set([...lost, ...strayed].map((n) => n.user_id))) {
      const theirs = [...(elsewhere.get(id) ?? []).filter((m) => !replacements.has(m)), ...moved.filter((m) => m.userId === id && !taken.has(spotOf(m)))];
      for (const [text, all] of groupBy(theirs, (m) => words(m, id))) saying.set(JSON.stringify([id, text]), all);
    }
    const alike = (n: Unread) => saying.get(JSON.stringify([n.user_id, n.excerpt]))?.shift();
    const unplaced = lost.filter((n) => {
      const same = alike(n);
      if (same === undefined) return true;
      stands(same);
      move(n, same);
      return false;
    });
    for (const n of strayed) {
      const same = alike(n);
      if (same !== undefined) stands(same);
    }
    for (const n of unplaced) {
      const next = someWent(n.user_id) ? elsewhere.get(n.user_id)?.find((m) => !replacements.has(m) && itsOwn(n, m)) : undefined;
      if (next !== undefined) {
        replaces(next);
        move(n, next);
        continue;
      }
      // Kept while the page mentions them elsewhere, so that a line that comes back, by an undo, isn't told of twice. What
      // someone else wrote meanwhile isn't in its place.
      if (someWent(n.user_id)) accountFor(n.user_id);
      say(n, n.block_id, "");
    }
    const news = new Set<Mention>();
    for (const n of empty) {
      const there = at.get(spotOfRow(n));
      if (there === undefined) continue;
      if (taken.has(spotOfRow(n))) ended.push(n.id);
      else if (there.every((m) => isNew.has(m) && !replacements.has(m) && !itsOwn(n, m))) {
        // Someone else mentions them here now, which is news of its own.
        ended.push(n.id);
        for (const m of there) news.add(m);
      } else {
        taken.add(spotOfRow(n));
        say(n, n.block_id, reworded(n, there, words));
      }
    }
    for (const m of added) if (!replacements.has(m) && !news.has(m) && someWent(m.userId)) replaces(m);

    // Only the ones that change are locked, and not one just marked read, which stays as it was.
    if (ended.length > 0) await db.query("DELETE FROM app.notification WHERE id = ANY($1) AND read_at IS NULL", [ended]);
    if (changed.length > 0) {
      await db.query("UPDATE app.notification n SET block_id = t.b, excerpt = t.e FROM unnest($1::text[], $2::text[], $3::text[]) AS t(i, b, e) WHERE n.id = t.i AND n.read_at IS NULL", [
        changed.map((n) => n.id),
        changed.map((n) => n.block_id),
        changed.map((n) => n.excerpt),
      ]);
    }
    return replacements;
  }
  for (const m of added) if (!replacements.has(m) && someWent(m.userId)) replaces(m);
  return replacements;
}

async function inTransaction(db: pg.PoolClient, pageId: string, epoch: number, seen: readonly Mention[], authorOf: AuthorOf): Promise<number> {
  const found = await db.query<{ workspace_id: string }>("SELECT workspace_id FROM app.page WHERE id = $1", [pageId]);
  const workspace = found.rows[0]?.workspace_id;
  if (workspace === undefined) return 0;
  // Uploads change access under this lock, so nobody loses the page between being checked and being told. Before the
  // page's own lock, the order a deletion takes them in.
  await db.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('fw_access:' || $1, 0))", [workspace]);
  await checkEpoch(db, pageId, epoch, "SHARE");
  // Notifications are also locked as people mark them, which waits for nothing above. The look fails, and looks again.
  await db.query(`SET LOCAL lock_timeout = ${LOCK_WAIT_MS}`);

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
  const replacements = await follow(db, pageId, { seen, before: rows, gone, added, authorOf });
  if (added.length === 0) return 0;
  await db.query("INSERT INTO app.page_mention (page_id, client_id, clock, block_id, user_id, author_id) SELECT $1, * FROM unnest($2::bigint[], $3::bigint[], $4::text[], $5::text[], $6::text[])", [
    pageId,
    added.map((m) => m.client),
    added.map((m) => m.clock),
    added.map((m) => m.blockId),
    added.map((m) => m.userId),
    added.map((m) => writerOf(m, authorOf)),
  ]);
  const fresh = added.filter((m) => !replacements.has(m) && writerOf(m, authorOf) !== null);
  if (fresh.length === 0) return 0;

  const readers = new Map<string, boolean>();
  for (const id of new Set(fresh.map((m) => m.userId))) readers.set(id, (await loadPageAccess(db, id, pageId)) !== "none");
  const words = await wordsFor(db, pageId, seen);
  let told = 0;
  for (const m of fresh) {
    const actor = writerOf(m, authorOf) as string;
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

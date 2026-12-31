import { ancestry, rank } from "./pages.ts";
import { guestRowId, type GuestRow, type Level } from "./types.ts";
import type { Verdict } from "./verdict.ts";
import { roleOf, type AccessView } from "./view.ts";

/**
 * The incremental update of the derived guest table (docs/design/m2-sync.md, "The guest table"). After a
 * change, the server recomputes the rows of the pages the change affected (`affectedPages` in
 * changes.ts) and writes only the difference, so PowerSync replicates only what changed. `oracle.ts`
 * computes the whole table from scratch, by a different walk, to check this against.
 */

/** One change may rewrite at most this many guest rows: about 0.2 s to commit and 1 s of everyone's sync. */
export const MAX_GUEST_ROWS_PER_CHANGE = 20_000;
/** A guest may see at most this many pages: their one bucket stays a size PowerSync handles well. */
export const MAX_PAGES_PER_GUEST = 10_000;
/**
 * A guest may see at most this many databases (M3 PR 6a), and this many relation properties joining them
 * (`guest_relation`). With MAX_WORKSPACES_PER_USER they bound what one person asks of PowerSync, which sends someone past
 * its limit nothing at all: raise any of the three only with the limit in powersync/service.yaml (decision 0201).
 */
export const MAX_DATABASES_PER_GUEST = 200;
export const MAX_RELATIONS_PER_GUEST = 1_000;

/**
 * The rows guests should have for these pages, sorted by id. Pages that don't exist or are Private get none, and nor do
 * a database's rows: a guest gets those with the database, through its id (M3 PR 6a), so a 50,000-row database is one
 * row here, not 50,000.
 */
export function guestRowsFor(view: AccessView, pageIds: Iterable<string>): GuestRow[] {
  const out: GuestRow[] = [];
  for (const pageId of new Set(pageIds)) {
    const page = view.page(pageId);
    if (!page || page.scope !== "workspace" || page.kind === "row") continue;
    const levels = new Map<string, Level>();
    for (const at of ancestry(view, page.id)) {
      for (const s of view.sharesOn(at.id)) {
        const now = levels.get(s.userId);
        if ((now !== undefined && rank(now) >= rank(s.level)) || roleOf(view, page.workspaceId, s.userId) !== "guest") continue;
        levels.set(s.userId, s.level);
      }
    }
    for (const [userId, level] of levels) {
      out.push({ userId, pageId, workspaceId: page.workspaceId, level, title: page.title, icon: page.icon, parentId: page.parentId, sortKey: page.sortKey, trashedAt: page.trashedAt });
    }
  }
  return sortRows(out);
}

export const sortRows = (rows: GuestRow[]): GuestRow[] => rows.sort((a, b) => compare(guestRowId(a), guestRowId(b)));

/** Byte order, as Postgres's COLLATE "C" sorts, not the locale's. */
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const same = (a: GuestRow, b: GuestRow): boolean =>
  a.level === b.level && a.title === b.title && a.icon === b.icon && a.parentId === b.parentId && a.sortKey === b.sortKey && a.trashedAt === b.trashedAt && a.workspaceId === b.workspaceId;

export type GuestUpdate = {
  /** Rows to insert or overwrite. */
  readonly put: readonly GuestRow[];
  /** Rows to delete, by key. */
  readonly remove: readonly { readonly userId: string; readonly pageId: string }[];
};

export type Planned = ({ readonly ok: true } & GuestUpdate) | Extract<Verdict, { ok: false }>;

/**
 * The difference between the rows stored for the affected pages (`current`) and the rows they should
 * have (`desired`), refused when it is too large: more than MAX_GUEST_ROWS_PER_CHANGE rows written, or a
 * guest pushed past MAX_PAGES_PER_GUEST. `totals` holds each guest's row count before the change; a
 * change that doesn't add to a guest's count is never refused for it, so an over-cap guest can still lose pages.
 */
export function guestUpdate(
  current: readonly GuestRow[],
  desired: readonly GuestRow[],
  totals: ReadonlyMap<string, number> = new Map(),
  databases: { readonly isDatabase: (pageId: string) => boolean; readonly totals: Pick<ReadonlyMap<string, number>, "get"> } = { isDatabase: () => false, totals: new Map() },
): Planned {
  const want = new Map(desired.map((r) => [guestRowId(r), r]));
  const have = new Map(current.map((r) => [guestRowId(r), r]));
  const put = sortRows(
    desired.filter((r) => {
      const old = have.get(guestRowId(r));
      return old === undefined || !same(r, old);
    }),
  );
  const remove = sortRows(current.filter((r) => !want.has(guestRowId(r)))).map(({ userId, pageId }) => ({ userId, pageId }));
  if (put.length + remove.length > MAX_GUEST_ROWS_PER_CHANGE) {
    return { ok: false, code: "too_large", reason: `this would update ${put.length + remove.length} guest rows; at most ${MAX_GUEST_ROWS_PER_CHANGE} at once` };
  }
  const gain = new Map<string, number>();
  for (const r of put) if (!have.has(guestRowId(r))) gain.set(r.userId, (gain.get(r.userId) ?? 0) + 1);
  for (const r of remove) gain.set(r.userId, (gain.get(r.userId) ?? 0) - 1);
  for (const [userId, delta] of gain) {
    const after = (totals.get(userId) ?? 0) + delta;
    if (delta > 0 && after > MAX_PAGES_PER_GUEST) {
      return { ok: false, code: "too_large", reason: `a guest would see ${after} pages; at most ${MAX_PAGES_PER_GUEST}` };
    }
  }
  const dbGain = new Map<string, number>();
  for (const r of put) if (!have.has(guestRowId(r)) && databases.isDatabase(r.pageId)) dbGain.set(r.userId, (dbGain.get(r.userId) ?? 0) + 1);
  for (const r of remove) if (databases.isDatabase(r.pageId)) dbGain.set(r.userId, (dbGain.get(r.userId) ?? 0) - 1);
  for (const [userId, delta] of dbGain) {
    const after = (databases.totals.get(userId) ?? 0) + delta;
    if (delta > 0 && after > MAX_DATABASES_PER_GUEST) {
      return { ok: false, code: "too_large", reason: `a guest would see ${after} databases; at most ${MAX_DATABASES_PER_GUEST}` };
    }
  }
  return { ok: true, put, remove };
}

/** Apply an update to a table held in memory, keyed by row id. For clients, tests and the oracle comparison. */
export function applyGuestUpdate(table: Map<string, GuestRow>, update: GuestUpdate): void {
  for (const key of update.remove) table.delete(guestRowId(key));
  for (const row of update.put) table.set(guestRowId(row), row);
}

import { guestRowId, guestRowsFor, guestUpdate, viewOf, type GuestRow } from "@workspace/access";
import type pg from "pg";
import { Refusal } from "./changes.ts";
import { databaseTotals, flush, guestRowsOf, guestTotals, loadWorld, relationsRefusal } from "./store.ts";

/**
 * Brings the guest rows of these pages up to date after a write that didn't come through the upload endpoint, such as
 * a guest joining through an invite (`accounts.ts`). The caller holds the
 * workspace's access lock and has already changed the pages, in the same transaction. Pages that no longer exist took
 * their rows with them by cascade.
 *
 * Throws a Refusal when the change would break a guest-table cap; the caller's transaction then rolls back.
 */
export async function refreshGuestRows(db: pg.ClientBase, workspaceId: string, pageIds: readonly string[]): Promise<void> {
  if (pageIds.length === 0) return;
  const world = await loadWorld(db, [workspaceId]);
  const ids = pageIds.filter((id) => world.pages.has(id));
  const current = await guestRowsOf(db, ids);
  // With no shares in the workspace, no guest sees a page, and no rows were stored for these pages to remove.
  if (world.shares.length === 0 && current.length === 0) return;
  const desired = guestRowsFor(viewOf(world), ids);
  const totals = await guestTotals(db, [...new Set(desired.map((r) => r.userId))]);
  const plan = guestUpdate(current, desired, totals, databaseTotals(totals, (id) => world.pages.get(id)?.kind === "database"));
  if (!plan.ok) throw new Refusal(plan.code, plan.reason);
  const before = new Map(current.map((r) => [guestRowId(r), r]));
  const after = new Map<string, GuestRow>(before);
  for (const key of plan.remove) after.delete(guestRowId(key));
  for (const row of plan.put) after.set(guestRowId(row), row);
  const isDatabase = (id: string) => world.pages.get(id)?.kind === "database";
  const gaining = new Set(plan.put.filter((r) => !before.has(guestRowId(r)) && isDatabase(r.pageId)).map((r) => r.userId));
  const refused = await relationsRefusal(db, [...gaining], before, before, after);
  if (refused !== null) throw new Refusal("too_large", refused);
  await flush(db, { before: world, after: world, deleted: new Set(), touched: new Set(), guestBefore: before, guestAfter: after, recheck: new Set() });
}

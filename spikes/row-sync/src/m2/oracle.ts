import type pg from "pg";

/**
 * The guest-visibility rule, written a second time in plain TypeScript with no SQL in common with
 * guest.ts, so the tests compare two independent implementations:
 *   a guest sees a workspace page if it or an ancestor is shared with them; the level is the highest
 *   shared on the page or any ancestor (edit beats view); Private pages are never visible to guests;
 *   only users whose role in the page's workspace is "guest" get rows.
 */
export type OraclePage = { id: string; workspace_id: string; scope: string; parent_id: string | null; title: string; sort_key: string; trashed: boolean };
export type OracleShare = { page_id: string; user_id: string; level: "view" | "edit" };
export type OracleMember = { workspace_id: string; user_id: string; role: string };
export type Visible = { id: string; user_id: string; page_id: string; level: "view" | "edit"; title: string; parent_id: string | null; sort_key: string; trashed: boolean };

export function guestVisibility(pages: readonly OraclePage[], shares: readonly OracleShare[], members: readonly OracleMember[]): Visible[] {
  const byId = new Map(pages.map((p) => [p.id, p]));
  const guests = new Set(members.filter((m) => m.role === "guest").map((m) => `${m.workspace_id}\u0000${m.user_id}`));
  const sharesOn = new Map<string, OracleShare[]>();
  for (const s of shares) sharesOn.set(s.page_id, [...(sharesOn.get(s.page_id) ?? []), s]);
  const out: Visible[] = [];
  for (const page of pages) {
    if (page.scope !== "workspace") continue;
    const level = new Map<string, "view" | "edit">();
    const seen = new Set<string>();
    for (let at: OraclePage | undefined = page; at && !seen.has(at.id); at = at.parent_id === null ? undefined : byId.get(at.parent_id)) {
      seen.add(at.id);
      for (const s of sharesOn.get(at.id) ?? []) {
        if (!guests.has(`${page.workspace_id}\u0000${s.user_id}`)) continue;
        if (s.level === "edit") level.set(s.user_id, "edit");
        else if (!level.has(s.user_id)) level.set(s.user_id, "view");
      }
    }
    for (const [user, l] of level) {
      out.push({ id: `${user}:${page.id}`, user_id: user, page_id: page.id, level: l, title: page.title, parent_id: page.parent_id, sort_key: page.sort_key, trashed: page.trashed });
    }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Read a workspace from Postgres and apply the rule. */
export async function oracleGuestPages(db: pg.ClientBase, workspaceId: string): Promise<Visible[]> {
  const pages = await db.query<OraclePage>(
    "SELECT id, workspace_id, scope, parent_id, title, sort_key, trashed_at IS NOT NULL AS trashed FROM page WHERE workspace_id = $1",
    [workspaceId],
  );
  const shares = await db.query<OracleShare>("SELECT s.page_id, s.user_id, s.level FROM page_share s JOIN page p ON p.id = s.page_id WHERE p.workspace_id = $1", [workspaceId]);
  const members = await db.query<OracleMember>("SELECT workspace_id, user_id, role FROM member WHERE workspace_id = $1", [workspaceId]);
  return guestVisibility(pages.rows, shares.rows, members.rows);
}

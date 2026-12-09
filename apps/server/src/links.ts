import { linkAccess, makeWorld, viewOf, type Link, type Page, type Role, type Scope } from "@workspace/access";
import { issueToken, LINK_AUDIENCE, LINK_VIEWER_NAME } from "@workspace/tokens";
import { createHash } from "node:crypto";
import type pg from "pg";

/**
 * Opening a read-only link (docs/design/m2-sync.md, "Read-only links"; M2 PR 12b). The public page posts the link's
 * token to `POST /api/links/open`, which trades it for a short-lived sync token naming the link, so the link itself is
 * never in a websocket URL or a log line. `apps/sync` checks every page the token opens against the link again.
 *
 * An unknown, revoked, trashed, Private or switched-off link, or one whose maker can no longer make links, gets the
 * same answer, so the answer says nothing about which.
 */

/** A link's token: 256 random bits in unpadded base64url, as the device makes it. */
export const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Link sync tokens live 15 minutes, as people's do; the public page trades the link again before that. */
export const LINK_TOKEN_S = 15 * 60;
/** A link's last view is written at most this often: its row is synced to every member's device. */
export const LAST_VIEW_EVERY = "1 hour";

export const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

export type OpenedLink = { syncToken: string; pageId: string; title: string; expiresAt: string };

type Found = {
  id: string;
  page_id: string;
  workspace_id: string;
  created_by: string;
  revoked: boolean;
  links_enabled: boolean;
  role: Role | null;
  removed: boolean | null;
  scope: Scope;
  owner_id: string | null;
  page_created_by: string | null;
  parent_id: string | null;
  title: string;
  icon: string | null;
  sort_key: string;
  trashed_at: Date | null;
};

/** Trades a link's token for a sync token on its page, or null for any link that doesn't open. */
export async function openLink(pool: pg.Pool, token: string, { secret, now = Date.now() }: { secret: string; now?: number }): Promise<OpenedLink | null> {
  if (!LINK_TOKEN.test(token)) return null;
  const { rows } = await pool.query<Found>(
    `SELECT l.id, l.page_id, l.workspace_id, l.created_by, l.revoked_at IS NOT NULL AS revoked, w.links_enabled, m.role, m.removed_at IS NOT NULL AS removed,
       p.scope, p.owner_id, p.created_by AS page_created_by, p.parent_id, p.title, p.icon, p.sort_key, p.trashed_at
     FROM app.page_link_token t
     JOIN app.page_link l ON l.id = t.link_id
     JOIN app.workspace w ON w.id = l.workspace_id
     JOIN app.page p ON p.id = l.page_id
     LEFT JOIN app.workspace_member m ON m.workspace_id = l.workspace_id AND m.user_id = l.created_by
     WHERE t.token_hash = $1`,
    [tokenHash(token)],
  );
  const row = rows[0];
  if (row === undefined) return null;
  const link: Link = { id: row.id, pageId: row.page_id, workspaceId: row.workspace_id, createdBy: row.created_by, revoked: row.revoked };
  // The link's own page is all the decision reads: a trash or a move into Private marks every page under it alike.
  const page: Page = {
    id: row.page_id,
    workspaceId: row.workspace_id,
    scope: row.scope,
    ownerId: row.owner_id,
    createdBy: row.page_created_by,
    parentId: row.parent_id,
    title: row.title,
    icon: row.icon,
    sortKey: row.sort_key,
    trashedAt: row.trashed_at === null ? null : row.trashed_at.toISOString(),
  };
  const world = makeWorld({
    pages: [{ ...page, parentId: null }],
    members: row.role === null ? [] : [{ workspaceId: row.workspace_id, userId: row.created_by, role: row.role, removed: row.removed === true }],
    links: [link],
    linksOff: row.links_enabled ? [] : [row.workspace_id],
  });
  if (linkAccess(viewOf(world), link, page.id) !== "view") return null;
  await pool.query(`UPDATE app.page_link SET last_viewed_at = now() WHERE id = $1 AND (last_viewed_at IS NULL OR last_viewed_at < now() - interval '${LAST_VIEW_EVERY}')`, [link.id]);
  const syncToken = issueToken({ sub: link.id, name: LINK_VIEWER_NAME }, { secret, audience: LINK_AUDIENCE, lifetimeS: LINK_TOKEN_S, now });
  return { syncToken, pageId: page.id, title: page.title, expiresAt: new Date(Math.floor(now / 1000) * 1000 + LINK_TOKEN_S * 1000).toISOString() };
}

/**
 * Link lookups allowed per client address in a window (M2 PR 12b). A token can't be guessed, so this guards the
 * database against floods, not the tokens against guessing. It is kept in memory: one API process serves a deployment.
 */
export class LinkLimiter {
  readonly max: number;
  readonly windowMs: number;
  readonly #seen = new Map<string, number[]>();

  constructor({ max = 30, windowMs = 60_000 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** Records a lookup from `client` and says whether it is allowed. */
  allow(client: string, now = Date.now()): boolean {
    const recent = (this.#seen.get(client) ?? []).filter((t) => now - t < this.windowMs);
    const allowed = recent.length < this.max;
    if (allowed) recent.push(now);
    if (recent.length === 0) this.#seen.delete(client);
    else this.#seen.set(client, recent);
    // Forget quiet clients now and then, so the map doesn't grow with every address ever seen.
    if (this.#seen.size > 10_000) for (const [k, times] of this.#seen) if (times.every((t) => now - t >= this.windowMs)) this.#seen.delete(k);
    return allowed;
  }
}

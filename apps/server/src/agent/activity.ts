import type pg from "pg";

/** How long `app.agent_action` keeps what an agent did (docs/design/m6-ai-mcp.md, "Agent edits"; decision 0081). */
export const AGENT_ACTION_DAYS = 90;

/** Deletes agent actions older than AGENT_ACTION_DAYS, a batch at a time. Returns how many went. */
export async function pruneAgentActions(pool: pg.Pool, { batch = 10_000, days = AGENT_ACTION_DAYS } = {}): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await pool.query("DELETE FROM app.agent_action WHERE id IN (SELECT id FROM app.agent_action WHERE at < now() - make_interval(days => $1) LIMIT $2)", [days, batch]);
    total += res.rowCount ?? 0;
    if ((res.rowCount ?? 0) < batch) return total;
  }
}

/** What an agent did, as the Tokens screen shows it (docs/design/m6-ai-mcp.md, "Agent edits"; M6 PR 4b). */
export type ActivityView = {
  id: string;
  at: string;
  via: "chat" | "mcp";
  /** The token or connected app it came through; null for chat. */
  tokenName: string | null;
  action: "create_page" | "create_database" | "rename_page" | "move_page" | "trash_page" | "create_row" | "update_row" | "trash_row";
  /** Whose agent it was; null once their account is deleted. */
  person: { id: string; name: string | null } | null;
  /**
   * The page or row it touched, when the one looking may see it: workspace pages, and their own Private ones. Never
   * someone else's Private page, not even its title.
   */
  page: { id: string; title: string; trashed: boolean } | null;
  /** Why there's no page: deleted for good since, or one the person looking can't see. */
  pageMissing: "deleted" | "hidden" | null;
};

/** How many a request lists at most. */
export const ACTIVITY_PAGE = 50;

/**
 * A place in the list: after the action at `at` with `id`. The time is in UTC to the microsecond, as `AT_UTC` writes it
 * whatever the database's DateStyle and TimeZone.
 */
const cursorOf = (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString("base64url");
const AT_UTC = `to_char(a.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || 'Z'`;
const PLACE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;
function placeOf(cursor: string): [string, string] | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== "string" || typeof value[1] !== "string" || value[1].length > 100) return null;
    const parts = PLACE.exec(value[0]);
    if (parts === null) return null;
    // A time that is one: no 13th month, 31st of April or 25th hour, which Postgres would refuse with an error.
    const [y, mo, d, h, mi, sec] = parts.slice(1).map(Number) as [number, number, number, number, number, number];
    const date = new Date(Date.UTC(y, mo - 1, d, h, mi, sec));
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d || date.getUTCHours() !== h || date.getUTCMinutes() !== mi || date.getUTCSeconds() !== sec) return null;
    return [value[0], value[1]];
  } catch {
    return null;
  }
}

export class ActivityRefusal extends Error {
  override name = "ActivityRefusal";
}

/**
 * Agent actions in a workspace, newest first, `limit` at a time: one person's (`of`), or everyone's (`of` null, for
 * those who manage tokens; the route decides). `viewer` is who's looking, for which pages they may see named.
 */
export async function listActivity(
  pool: pg.Pool,
  viewer: { workspaceId: string; userId: string },
  of: string | null,
  cursor: string | null,
  limit = ACTIVITY_PAGE,
): Promise<{ actions: ActivityView[]; next: string | null }> {
  const place = cursor === null ? null : placeOf(cursor);
  if (cursor !== null && place === null) throw new ActivityRefusal("that place in the list isn't one");
  const { rows } = await pool.query<{
    id: string;
    at_text: string;
    via: "chat" | "mcp";
    token_name: string | null;
    action: ActivityView["action"];
    user_id: string | null;
    person_name: string | null;
    page_id: string | null;
    title: string | null;
    trashed: boolean | null;
    visible: boolean | null;
  }>(
    `SELECT a.id, ${AT_UTC} AS at_text, a.via, a.token_name, a.action, a.user_id, pr.name AS person_name, a.page_id,
            p.title, p.trashed_at IS NOT NULL AS trashed, (p.workspace_id = a.workspace_id AND (p.scope = 'workspace' OR p.owner_id = $2)) AS visible
       FROM app.agent_action a
       LEFT JOIN app.page p ON p.id = a.page_id
       LEFT JOIN app.profile pr ON pr.user_id = a.user_id
      WHERE a.workspace_id = $1 AND ($3::text IS NULL OR a.user_id = $3)
        AND ($4::timestamptz IS NULL OR (a.at, a.id) < ($4::timestamptz, $5::text))
      ORDER BY a.at DESC, a.id DESC
      LIMIT $6`,
    [viewer.workspaceId, viewer.userId, of, place?.[0] ?? null, place?.[1] ?? null, limit + 1],
  );
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    actions: shown.map((r) => ({
      id: r.id,
      // To the millisecond, as JavaScript's dates are; read from the same UTC text as the place, whatever the DateStyle.
      at: `${r.at_text.slice(0, 23)}Z`,
      via: r.via,
      tokenName: r.token_name,
      action: r.action,
      person: r.user_id === null ? null : { id: r.user_id, name: r.person_name },
      page: r.page_id !== null && r.visible === true ? { id: r.page_id, title: r.title ?? "", trashed: r.trashed === true } : null,
      pageMissing: r.page_id === null || r.title === null ? "deleted" : r.visible === true ? null : "hidden",
    })),
    next: rows.length > limit && last !== undefined ? cursorOf(last.at_text, last.id) : null,
  };
}

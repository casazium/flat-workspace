import { MAX_WORKSPACES_PER_USER } from "@workspace/access";
import { notifyAccess } from "@workspace/db";
import { workspaceNameOf } from "@workspace/schema/workspace-name";
import { isDisplayName } from "@workspace/tokens";
import type pg from "pg";
import { AccountError, setProfile, type Joined } from "../accounts.ts";

/**
 * Workspaces people make for themselves (docs/design/ui-step-4.md, "4b"; decision 0129). The operator's, made by
 * `admin invite`, have no maker and count for nobody.
 */
/** How many workspaces on Free someone may have made that are still there. */
export const FREE_WORKSPACES = 2;
/** How many on Free they may make in MADE_WITHIN_DAYS, deleted ones too: a deleted workspace is kept that long. */
export const MADE_AT_MOST = 5;
export const MADE_WITHIN_DAYS = 30;

/** An id the app chose: `w_` and at least 128 random bits, which nobody else's workspace has. */
export const NEW_WORKSPACE_ID = /^w_[A-Za-z0-9_-]{22,64}$/;

export type NewWorkspace = { id: string; name: string; displayName?: string | undefined };

/**
 * Makes a workspace on Free with `userId` as its owner. The same id again, by the same person, answers with the
 * workspace it made: the app asks again when an answer didn't arrive. Under the account's lock, which joining takes
 * too, so requests at the same moment can't pass a limit together.
 */
export async function makeWorkspace(pool: pg.Pool, userId: string, { id, name: typed, displayName }: NewWorkspace): Promise<Joined> {
  if (!NEW_WORKSPACE_ID.test(id)) throw new RangeError("a new workspace's id is w_ and 22 to 64 letters, digits, - or _");
  const name = workspaceNameOf(typed);
  if (name === null) throw new RangeError("a workspace name is 1 to 200 visible characters");
  const display = displayName?.trim();
  if (display !== undefined && !isDisplayName(display)) throw new RangeError("a name is visible text of at most 100 characters");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.member:' || $1))", [userId]);
    const had = await client.query<{ name: string; role: Joined["role"] | null }>(
      `SELECT w.name, m.role FROM app.workspace w
         LEFT JOIN app.workspace_member m ON m.workspace_id = w.id AND m.user_id = $2 AND m.removed_at IS NULL AND w.created_by = $2
        WHERE w.id = $1`,
      [id, userId],
    );
    if (had.rows[0] !== undefined) {
      if (had.rows[0].role === null) throw new AccountError(409, "that workspace can't be made; try again");
      await client.query("COMMIT");
      return { workspace: { id, name: had.rows[0].name }, role: had.rows[0].role };
    }
    const { rows } = await client.query<{ joined: number; live: number; lately: number; named: boolean }>(
      `SELECT (SELECT count(*)::int FROM app.workspace_member WHERE user_id = $1 AND removed_at IS NULL) AS joined,
              count(*) FILTER (WHERE deleted_at IS NULL)::int AS live,
              count(*) FILTER (WHERE created_at > now() - make_interval(days => $2))::int AS lately,
              EXISTS (SELECT 1 FROM app.profile WHERE user_id = $1) AS named
         FROM app.workspace WHERE created_by = $1 AND app.workspace_plan_at(id, now()) = 'free'`,
      [userId, MADE_WITHIN_DAYS],
    );
    const now = rows[0]!;
    if (now.joined >= MAX_WORKSPACES_PER_USER) throw new AccountError(409, `an account can be in at most ${MAX_WORKSPACES_PER_USER} workspaces`);
    if (now.live >= FREE_WORKSPACES) {
      throw new AccountError(409, `you've made ${now.live} workspaces on the Free plan, and one person can have ${FREE_WORKSPACES}: delete one, or move one to a paid plan`);
    }
    if (now.lately >= MADE_AT_MOST) throw new AccountError(409, `you've made ${now.lately} workspaces in the last ${MADE_WITHIN_DAYS} days, counting deleted ones: try again later`);
    // Others see who is in a workspace by name, and nothing in one opens for an account without (accounts.ts).
    if (display !== undefined) await setProfile(client, userId, display);
    else if (!now.named) throw new RangeError("choose the name others will see");
    await client.query("INSERT INTO app.workspace (id, name, created_by) VALUES ($1, $2, $3)", [id, name, userId]);
    await client.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [id, userId]);
    await notifyAccess(client, { users: [userId] });
    await client.query("COMMIT");
    return { workspace: { id, name }, role: "owner" };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

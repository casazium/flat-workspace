import type pg from "pg";

/**
 * M1's members (M2 PR 13b, migration 0011): they had no account, so mentions of them in page bodies name an id no
 * account has. An operator links one to the account its person now has, and every device then shows that account's
 * name in those mentions. No page body is rewritten.
 */
export type LegacyMember = { id: string; name: string; accountId: string | null; accountName: string | null; accountEmail: string | null };

/** A workspace's M1 members, by name, with the account each is linked to. */
export async function legacyMembers(pool: pg.Pool, workspaceId: string): Promise<LegacyMember[]> {
  const found = await pool.query<LegacyMember>(
    `SELECT l.id, l.name, l.account_id AS "accountId", p.name AS "accountName", u.email AS "accountEmail"
     FROM app.legacy_member l LEFT JOIN auth."user" u ON u.id = l.account_id LEFT JOIN app.profile p ON p.user_id = l.account_id
     WHERE l.workspace_id = $1 ORDER BY l.name, l.id`,
    [workspaceId],
  );
  return found.rows;
}

export type Linked =
  | { ok: true; id: string; name: string; workspaceId: string; accountId: string; accountName: string | null; accountEmail: string; previous: string | null }
  | { ok: false; reason: string };

/**
 * Links an M1 member to an account, named by its id or its email address. The account must be, or have been, a member
 * of the M1 member's workspace: a link shows the account's name to everyone there, so it can't name a stranger.
 */
export async function linkLegacy(pool: pg.Pool, legacyId: string, account: string): Promise<Linked> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const legacy = await client.query<{ name: string; workspace_id: string; account_id: string | null }>(
      "SELECT name, workspace_id, account_id FROM app.legacy_member WHERE id = $1 FOR UPDATE",
      [legacyId],
    );
    const found = legacy.rows[0];
    if (found === undefined) return await refuse(client, `no M1 member ${legacyId}`);
    const byEmail = account.includes("@");
    const user = await client.query<{ id: string; email: string }>(`SELECT id, email FROM auth."user" WHERE ${byEmail ? "email = lower(trim($1))" : "id = $1"}`, [account]);
    const target = user.rows[0];
    if (target === undefined) return await refuse(client, `no account ${account}`);
    const member = await client.query("SELECT 1 FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2", [found.workspace_id, target.id]);
    if (member.rowCount === 0) return await refuse(client, `${account} has never been in ${found.workspace_id}; invite them first`);
    await client.query("UPDATE app.legacy_member SET account_id = $2 WHERE id = $1", [legacyId, target.id]);
    const name = (await client.query<{ name: string }>("SELECT name FROM app.profile WHERE user_id = $1", [target.id])).rows[0]?.name ?? null;
    await client.query("COMMIT");
    return { ok: true, id: legacyId, name: found.name, workspaceId: found.workspace_id, accountId: target.id, accountName: name, accountEmail: target.email, previous: found.account_id };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function refuse(client: pg.PoolClient, reason: string): Promise<Linked> {
  await client.query("ROLLBACK");
  return { ok: false, reason };
}

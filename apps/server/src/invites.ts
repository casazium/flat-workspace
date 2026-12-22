import type { Role } from "@workspace/access";
import { workspaceNameOf } from "@workspace/schema/workspace-name";
import type pg from "pg";
import { hashSecret, newId, newSecret } from "./secrets.ts";

/**
 * Workspaces and their invite links, made by the operator's `admin invite` and by owners and admins
 * (`POST /api/invites`); people make workspaces of their own in workspaces/make.ts. An invite carries the role it gives; a signed-in account redeems it (`accounts.ts`). Only
 * hashes of the secrets are stored. M1's invite sign-in, which made members without accounts, is gone (M2 PR 13a).
 */
export const INVITE_DAYS = 14;
export const MAX_INVITE_DAYS = 365;

/** Any invite that can't be used: unknown, expired, revoked or used up. The caller isn't told which. */
export class InviteError extends Error {
  override name = "InviteError";
}

/**
 * A workspace id: 1 to 200 printable ASCII characters, no spaces. It travels in the `x-workspace-id` header, which
 * browsers refuse to send with any other character, so an id with one could never be opened (migration 0010).
 */
export const WORKSPACE_ID = /^[!-~]{1,200}$/;

/** Creates the workspace if it doesn't exist yet, and returns its name as stored. */
export async function ensureWorkspace(pool: pg.Pool, id: string, name: string): Promise<string> {
  if (!WORKSPACE_ID.test(id)) throw new RangeError("a workspace id is 1 to 200 printable ASCII characters, with no spaces");
  const clean = workspaceNameOf(name);
  if (clean === null) throw new RangeError("a workspace name is 1 to 200 visible characters");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING", [id, clean]);
  return (await pool.query<{ name: string }>("SELECT name FROM app.workspace WHERE id = $1", [id])).rows[0]!.name;
}

/** `createdBy`: the account that made it, or null for the operator. */
export type InviteOptions = { role: Role; days?: number; maxUses?: number | null; createdBy?: string | null };
export type Invite = { id: string; secret: string; expiresAt: Date };

/** A new invite to an existing workspace, giving `role`. The secret is returned once and never stored. */
export async function createInvite(pool: pg.Pool, workspaceId: string, { role, days = INVITE_DAYS, maxUses = null, createdBy = null }: InviteOptions): Promise<Invite> {
  if (!Number.isInteger(days) || days < 1 || days > MAX_INVITE_DAYS) throw new RangeError(`days must be a whole number from 1 to ${MAX_INVITE_DAYS}`);
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) throw new RangeError("maxUses must be a positive whole number");
  const secret = newSecret();
  const id = newId("inv");
  const created = await pool.query<{ expires_at: Date }>(
    "INSERT INTO app.invite (id, workspace_id, secret_hash, max_uses, expires_at, role, created_by) VALUES ($1, $2, $3, $4, now() + make_interval(days => $5), $6, $7) RETURNING expires_at",
    [id, workspaceId, hashSecret(secret), maxUses, days, role, createdBy],
  );
  return { id, secret, expiresAt: created.rows[0]!.expires_at };
}

/** Revokes an invite. Memberships it already gave stay. Returns false if there was nothing to revoke. */
export async function revokeInvite(pool: pg.Pool, id: string): Promise<boolean> {
  const revoked = await pool.query("UPDATE app.invite SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL", [id]);
  return revoked.rowCount === 1;
}

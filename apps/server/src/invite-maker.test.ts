import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { pendingRedemption, startRedemption } from "./accounts.ts";
import { deleteAccount } from "./deletion/deletion.ts";
import { createInvite, ensureWorkspace, InviteError } from "./invites.ts";

/** An invite works only while the person who made it could still make it (accounts.ts, MAKER_CAN_INVITE). */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
async function setup(makerRole: "owner" | "admin") {
  const id = `w_maker_${++n}`;
  await ensureWorkspace(pool, id, `Maker ${n}`);
  const maker = `u_maker_${n}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, '', $1 || '@example.test', true)`, [maker]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [id, maker, makerRole]);
  if (makerRole === "admin") {
    // Someone else owns it, so the admin can be removed or deleted.
    const owner = `u_owner_${n}`;
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, '', $1 || '@example.test', true)`, [owner]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [id, owner]);
  }
  return { id, maker };
}
const works = async (secret: string) => {
  try {
    const started = await startRedemption(pool, secret);
    return (await pendingRedemption(pool, started.secret)) !== null;
  } catch (error) {
    if (error instanceof InviteError) return false;
    throw error;
  }
};
const setRole = (w: { id: string; maker: string }, role: string) => pool.query("UPDATE app.workspace_member SET role = $3 WHERE workspace_id = $1 AND user_id = $2", [w.id, w.maker, role]);

describe("positive", () => {
  it("an admin's invite works while they're an admin", async () => {
    const w = await setup("admin");
    expect(await works((await createInvite(pool, w.id, { role: "admin", createdBy: w.maker })).secret)).toBe(true);
  });

  it("an owner's invite to be an owner works while they're an owner", async () => {
    const w = await setup("owner");
    expect(await works((await createInvite(pool, w.id, { role: "owner", createdBy: w.maker })).secret)).toBe(true);
  });

  it("an operator's invite, with no maker, works", async () => {
    const w = await setup("admin");
    expect(await works((await createInvite(pool, w.id, { role: "owner" })).secret)).toBe(true);
  });
});

describe("negative", () => {
  it("stops when its maker is removed", async () => {
    const w = await setup("admin");
    const invite = await createInvite(pool, w.id, { role: "admin", days: 365, createdBy: w.maker });
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [w.id, w.maker]);
    expect(await works(invite.secret)).toBe(false);
  });

  it("stops when its maker is made a member or a guest", async () => {
    for (const role of ["member", "guest"]) {
      const w = await setup("admin");
      const invite = await createInvite(pool, w.id, { role: "member", createdBy: w.maker });
      await setRole(w, role);
      expect(await works(invite.secret), role).toBe(false);
    }
  });

  it("stops, and stays stopped, when its maker's account is deleted", async () => {
    const w = await setup("admin");
    const invite = await createInvite(pool, w.id, { role: "admin", createdBy: w.maker });
    await deleteAccount(pool, w.maker);
    expect((await pool.query<{ revoked: boolean }>("SELECT revoked_at IS NOT NULL AS revoked FROM app.invite WHERE id = $1", [invite.id])).rows[0]!.revoked).toBe(true);
    expect(await works(invite.secret)).toBe(false);
  });

  it("a pending redemption stops too when the maker loses the right mid-way", async () => {
    const w = await setup("admin");
    const invite = await createInvite(pool, w.id, { role: "member", createdBy: w.maker });
    const started = await startRedemption(pool, invite.secret);
    await setRole(w, "member");
    expect(await pendingRedemption(pool, started.secret)).toBeNull();
  });
});

describe("edge cases", () => {
  it("an owner made an admin keeps their invites below owner, not their invites to be an owner", async () => {
    const w = await setup("owner");
    const second = `u_second_${n}`;
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, '', $1 || '@example.test', true)`, [second]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [w.id, second]);
    const toOwner = await createInvite(pool, w.id, { role: "owner", createdBy: w.maker });
    const toAdmin = await createInvite(pool, w.id, { role: "admin", createdBy: w.maker });
    await setRole(w, "admin");
    expect([await works(toOwner.secret), await works(toAdmin.secret)]).toEqual([false, true]);
  });

  it("works again if the maker gets the right back", async () => {
    const w = await setup("admin");
    const invite = await createInvite(pool, w.id, { role: "member", createdBy: w.maker });
    await setRole(w, "member");
    expect(await works(invite.secret)).toBe(false);
    await setRole(w, "admin");
    expect(await works(invite.secret)).toBe(true);
  });

  it("a maker's membership elsewhere doesn't count", async () => {
    const w = await setup("admin");
    const other = await setup("owner");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [other.id, w.maker]);
    const invite = await createInvite(pool, w.id, { role: "member", createdBy: w.maker });
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [w.id, w.maker]);
    expect(await works(invite.secret)).toBe(false);
  });
});

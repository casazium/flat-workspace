import { MAX_WORKSPACES_PER_USER } from "@workspace/access";
import { ACCESS_CHANNEL, parseNotice } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { AccountError, memberSession } from "../accounts.ts";
import { deleteAccount, deleteWorkspace, purgeDeletedWorkspaces, restoreWorkspace } from "../deletion/deletion.ts";
import { ensureWorkspace } from "../invites.ts";
import { setPlan } from "../plans/plans.ts";
import { FREE_WORKSPACES, MADE_AT_MOST, MADE_WITHIN_DAYS, makeWorkspace } from "./make.ts";

/** Workspaces people make for themselves (decision 0129), against a real database. */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const wid = () => `w_${String(++n).padStart(22, "0")}`;
async function person(name: string | null = "Ada"): Promise<string> {
  const id = `u_${++n}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, '', $1 || '@example.test', true)`, [id]);
  if (name !== null) await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2)", [id, name]);
  return id;
}
const make = (user: string, name = "Lab", id = wid()) => makeWorkspace(pool, user, { id, name });
const refused = async (work: Promise<unknown>): Promise<string> => {
  const error = await work.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AccountError);
  expect((error as AccountError).status).toBe(409);
  return (error as AccountError).message;
};
const made = async (user: string) => (await pool.query<{ id: string }>("SELECT id FROM app.workspace WHERE created_by = $1 AND deleted_at IS NULL ORDER BY id", [user])).rows.map((r) => r.id);
/** As if it had been made some days ago. */
const age = (id: string, days: number) => pool.query("UPDATE app.workspace SET created_at = now() - make_interval(days => $2) WHERE id = $1", [id, days]);

describe("positive", () => {
  it("makes a workspace on Free with its maker as the owner, who can open it at once", async () => {
    const ada = await person();
    const { workspace, role } = await make(ada, "  Fernway   Studio ");
    expect({ name: workspace.name, role }).toEqual({ name: "Fernway Studio", role: "owner" });
    expect(await memberSession(pool, ada, workspace.id)).toMatchObject({ workspaceName: "Fernway Studio", role: "owner", userName: "Ada" });
    expect((await pool.query("SELECT app.workspace_plan_at($1, now()) AS plan", [workspace.id])).rows).toEqual([{ plan: "free" }]);
  });

  it("lets someone have two on Free, and another for each that is paid for, comped or deleted", async () => {
    const ada = await person();
    const [first, second] = [(await make(ada)).workspace.id, (await make(ada)).workspace.id];
    await refused(make(ada));
    await setPlan(pool, first, "team");
    await make(ada);
    await refused(make(ada));
    await deleteWorkspace(pool, second, ada, "Lab");
    await make(ada);
    await refused(make(ada));
    expect(await made(ada)).toHaveLength(FREE_WORKSPACES + 1);
  });

  it("takes the name others see from someone who never chose one, and changes it for someone who sends another", async () => {
    const [none, ada] = [await person(null), await person("Ada")];
    const { workspace } = await makeWorkspace(pool, none, { id: wid(), name: "Lab", displayName: " Grace " });
    expect((await memberSession(pool, none, workspace.id))!.userName).toBe("Grace");
    const own = await makeWorkspace(pool, ada, { id: wid(), name: "Lab", displayName: "Ada L" });
    expect((await memberSession(pool, ada, own.workspace.id))!.userName).toBe("Ada L");
  });
});

describe("negative", () => {
  it("tells the services about its maker once it's made, and nothing when it's refused", async () => {
    const [ada, none] = [await person(), await person(null)];
    const heard: unknown[] = [];
    const listener = await pool.connect();
    try {
      listener.on("notification", (n) => heard.push(parseNotice(n.payload ?? "")));
      await listener.query(`LISTEN ${ACCESS_CHANNEL}`);
      await expect(make(none)).rejects.toThrow();
      await listener.query("SELECT 1");
      expect(heard).toEqual([]);
      await make(ada);
      await listener.query("SELECT 1");
      expect(JSON.stringify(heard)).toContain(ada);
    } finally {
      await listener.query("UNLISTEN *");
      listener.release();
    }
  });

  it("says why not, with how many they have and what to do", async () => {
    const ada = await person();
    await make(ada);
    await make(ada);
    expect(await refused(make(ada))).toBe("you've made 2 workspaces on the Free plan, and one person can have 2: delete one, or move one to a paid plan");
  });

  it("refuses names and ids that can't be, and leaves nothing behind", async () => {
    const ada = await person();
    for (const name of ["", "   ", "\u200b", "a\u0000b", "x".repeat(201)]) await expect(make(ada, name), JSON.stringify(name)).rejects.toThrow(RangeError);
    for (const id of ["", "w_short", "x_0000000000000000000001", `w_${"a".repeat(65)}`, "w_00000000000000000 0001", "w_demo"]) await expect(make(ada, "Lab", id), id).rejects.toThrow(RangeError);
    await expect(makeWorkspace(pool, ada, { id: wid(), name: "Lab", displayName: " " })).rejects.toThrow("a name is visible text");
    expect(await made(ada)).toEqual([]);
  });

  it("refuses someone without a name others see until they choose one", async () => {
    const none = await person(null);
    const id = wid();
    await expect(make(none, "Lab", id)).rejects.toThrow("choose the name others will see");
    expect((await pool.query("SELECT 1 FROM app.workspace WHERE id = $1", [id])).rowCount).toBe(0);
  });

  it("gives nobody else's workspace away for its id, nor one the person has been removed from or deleted", async () => {
    const [ada, eve] = [await person(), await person()];
    const { workspace } = await make(ada);
    expect(await refused(make(eve, "Mine", workspace.id))).toBe("that workspace can't be made; try again");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [workspace.id, eve]);
    await refused(make(eve, "Mine", workspace.id));
    await deleteWorkspace(pool, workspace.id, ada, "Lab");
    await refused(make(ada, "Lab", workspace.id));
  });

  it("refuses someone already in as many workspaces as an account can be", async () => {
    const ada = await person();
    await pool.query("INSERT INTO app.workspace (id, name) SELECT 'w_full_' || i, 'Full' FROM generate_series(1, $1::int) i", [MAX_WORKSPACES_PER_USER]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) SELECT 'w_full_' || i, $2, 'member' FROM generate_series(1, $1::int) i", [MAX_WORKSPACES_PER_USER, ada]);
    expect(await refused(make(ada))).toBe(`an account can be in at most ${MAX_WORKSPACES_PER_USER} workspaces`);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1 AND workspace_id = 'w_full_1'", [ada]);
    await make(ada);
  });
});

describe("edge cases", () => {
  it("answers the same request again with the workspace it made, though it is at the limit now and was renamed since", async () => {
    const ada = await person();
    const id = wid();
    await make(ada, "Lab", id);
    await make(ada);
    await pool.query("UPDATE app.workspace SET name = 'Renamed' WHERE id = $1", [id]);
    expect(await make(ada, "Lab", id)).toEqual({ workspace: { id, name: "Renamed" }, role: "owner" });
    expect(await made(ada)).toHaveLength(2);
  });

  it("lets no more through when many are asked for at once, and makes one for the same request twice at once", async () => {
    const [ada, bo] = [await person(), await person()];
    const all = await Promise.allSettled(Array.from({ length: 6 }, () => make(ada)));
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(FREE_WORKSPACES);
    const id = wid();
    const twice = await Promise.all([make(bo, "Lab", id), make(bo, "Lab", id)]);
    expect(twice[0]).toEqual(twice[1]);
    expect(await made(bo)).toEqual([id]);
  });

  it("counts what someone made, not what they own: joined, given and operator's workspaces are free of it, one given away isn't", async () => {
    const [ada, bo] = [await person(), await person()];
    for (const id of ["w_operator_1", "w_operator_2"]) {
      await ensureWorkspace(pool, id, "Theirs");
      await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [id, ada]);
    }
    const { workspace } = await make(ada);
    await make(ada);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [workspace.id, bo]);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [workspace.id, ada]);
    await refused(make(ada));
    await make(bo);
    await make(bo);
  });

  it("counts a comp that has ended from that moment, before the nightly run records it", async () => {
    const ada = await person();
    const { workspace } = await make(ada);
    await make(ada);
    await setPlan(pool, workspace.id, "team");
    await pool.query("UPDATE app.workspace_plan SET comped_until = now() - interval '1 second' WHERE workspace_id = $1", [workspace.id]);
    await refused(make(ada));
  });

  it(`stops making and deleting over and over at ${MADE_AT_MOST} in ${MADE_WITHIN_DAYS} days, and lets go as they age or are purged`, async () => {
    const ada = await person();
    const ids: string[] = [];
    for (let i = 0; i < MADE_AT_MOST; i++) {
      const { workspace } = await make(ada);
      ids.push(workspace.id);
      await deleteWorkspace(pool, workspace.id, ada, "Lab");
    }
    expect(await refused(make(ada))).toBe("you've made 5 workspaces in the last 30 days, counting deleted ones: try again later");
    await age(ids[0]!, MADE_WITHIN_DAYS - 1);
    await refused(make(ada));
    await age(ids[0]!, MADE_WITHIN_DAYS + 1);
    await make(ada);
    await refused(make(ada));
    await pool.query("UPDATE app.workspace SET deleted_at = now() - interval '31 days' WHERE id = $1", [ids[1]]);
    expect((await purgeDeletedWorkspaces(pool)).purged).toEqual([ids[1]]);
    await make(ada);
  });

  it("takes nothing away when a restored workspace puts someone over, only the next one", async () => {
    const ada = await person();
    const { workspace } = await make(ada);
    await deleteWorkspace(pool, workspace.id, ada, "Lab");
    await make(ada);
    await make(ada);
    await restoreWorkspace(pool, workspace.id);
    expect(await made(ada)).toHaveLength(3);
    expect(await refused(make(ada))).toContain("you've made 3 workspaces");
  });

  it("keeps a workspace whose maker deletes their account, with no maker", async () => {
    const [ada, bo] = [await person(), await person()];
    const { workspace } = await make(ada);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [workspace.id, bo]);
    await deleteAccount(pool, ada);
    expect((await pool.query("SELECT created_by, deleted_at FROM app.workspace WHERE id = $1", [workspace.id])).rows).toEqual([{ created_by: null, deleted_at: null }]);
  });
});

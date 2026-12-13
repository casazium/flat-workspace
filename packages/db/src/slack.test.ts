import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { testDatabase } from "./testing.ts";

/** What devices know of a workspace's Slack connection (migration 0025): the team's name while messages can be sent, kept by a trigger. */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
let ws = "";
beforeEach(async () => {
  ws = `w_${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Studio')", [ws]);
});
const install = (over: { team?: string; workspace?: string } = {}) =>
  pool.query("INSERT INTO app.slack_install (workspace_id, team_id, team_name, token) VALUES ($1, 'T1', $2, '\\x00')", [over.workspace ?? ws, over.team ?? "Acme"]);
const team = async (workspace = ws) => (await pool.query<{ slack_team: string | null }>("SELECT slack_team FROM app.workspace WHERE id = $1", [workspace])).rows[0]?.slack_team;

describe("positive", () => {
  it("names the team while it's connected, under its newest name", async () => {
    expect(await team()).toBeNull();
    await install();
    expect(await team()).toBe("Acme");
    await pool.query("UPDATE app.slack_install SET team_name = 'Acme Two' WHERE workspace_id = $1", [ws]);
    expect(await team()).toBe("Acme Two");
    await pool.query("DELETE FROM app.slack_install WHERE workspace_id = $1", [ws]);
    expect(await team()).toBeNull();
  });

  it("names none while the connection is broken, and names it again once it's mended", async () => {
    await install();
    await pool.query("UPDATE app.slack_install SET broken_at = now() WHERE workspace_id = $1", [ws]);
    expect(await team()).toBeNull();
    await pool.query("UPDATE app.slack_install SET broken_at = NULL WHERE workspace_id = $1", [ws]);
    expect(await team()).toBe("Acme");
  });
});

describe("negative", () => {
  it("leaves other workspaces alone", async () => {
    const other = ws;
    ws = `w_${++n}`;
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Lab')", [ws]);
    await install();
    expect([await team(other), await team()]).toEqual([null, "Acme"]);
  });

  it("refuses a second connection for a workspace, and one with no team", async () => {
    await install();
    await expect(install({ team: "Other" })).rejects.toThrow(/slack_install_pkey/);
    await expect(pool.query("UPDATE app.slack_install SET team_id = '' WHERE workspace_id = $1", [ws])).rejects.toThrow(/team_id/);
  });

  it("gives the token to nobody who reads the synced tables", async () => {
    const { rows } = await pool.query("SELECT tablename FROM pg_publication_tables WHERE pubname = 'powersync' AND tablename LIKE '%slack%'");
    expect(rows).toEqual([]);
    const { rows: grants } = await pool.query("SELECT has_table_privilege('powersync_role', 'app.slack_install', 'SELECT') AS may");
    expect(grants).toEqual([{ may: false }]);
  });
});

describe("edge cases", () => {
  it("doesn't rewrite the workspace's row, which every device would download, for a change devices don't see", async () => {
    await install();
    const version = async () => (await pool.query<{ xmin: string }>("SELECT xmin::text FROM app.workspace WHERE id = $1", [ws])).rows[0]!.xmin;
    const before = await version();
    await pool.query("UPDATE app.slack_install SET hold_until = now(), token = '\\x01' WHERE workspace_id = $1", [ws]);
    await pool.query("UPDATE app.slack_install SET team_name = 'Acme' WHERE workspace_id = $1", [ws]);
    expect(await version()).toBe(before);
  });

  it("goes with its workspace, and stays when whoever connected it is deleted", async () => {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'A', $1 || '@example.test', true)`, [`u_${ws}`]);
    await install();
    await pool.query("UPDATE app.slack_install SET connected_by = $2 WHERE workspace_id = $1", [ws, `u_${ws}`]);
    await pool.query(`DELETE FROM auth."user" WHERE id = $1`, [`u_${ws}`]);
    expect((await pool.query("SELECT connected_by FROM app.slack_install WHERE workspace_id = $1", [ws])).rows).toEqual([{ connected_by: null }]);
    await pool.query("DELETE FROM app.workspace WHERE id = $1", [ws]);
    expect((await pool.query("SELECT 1 FROM app.slack_install WHERE workspace_id = $1", [ws])).rowCount).toBe(0);
  });
});

import { memberAccess } from "@workspace/sync/access";
import { HISTORY_NOTICE_DAYS } from "@workspace/schema/plans";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { textsIn } from "./person.ts";
import { body, makeTeams, MARK, MARK_EMAIL, removeTeams, sessionCookie, type Size } from "./teams.ts";

const db = await testDatabase();
const { pool } = db;
afterAll(() => db.drop());
const SMALL: Size = { people: 2, pages: 7, blocks: 9, rows: 3 };
const make = (teams = 1, size = SMALL) => makeTeams({ pool, secret: "s".repeat(32), secure: true, teams, size });
const count = async (sql: string, values: unknown[] = []) => Number((await pool.query(`SELECT count(*) AS n FROM ${sql}`, values)).rows[0].n);
beforeEach(() => removeTeams(pool));

describe("positive", () => {
  it("makes whole teams: people who are signed in and may edit, pages with words, and a database with rows", async () => {
    const [team, other] = await make(2);
    expect(team!.workspaceId).not.toBe(other!.workspaceId);
    expect([team!.people.length, team!.pages.length, team!.rows.length]).toEqual([2, 7, 3]);
    const access = memberAccess(pool);
    for (const p of team!.people) {
      expect(await access({ userId: p.userId }, team!.pages[6]!)).toBe("edit");
      expect(await access({ userId: p.userId }, other!.pages[0]!)).toBe("none");
      const token = decodeURIComponent(p.cookie.split("=").slice(1).join("=")).split(".")[0];
      expect(await count(`auth."session" WHERE token = $1 AND "userId" = $2 AND "expiresAt" > now() + interval '11 hours'`, [token, p.userId])).toBe(1);
    }
    expect(await count("app.page WHERE workspace_id = $1 AND kind = 'page' AND parent_id IS NULL", [team!.workspaceId])).toBe(5);
    expect((await pool.query("SELECT cells FROM app.row_values WHERE id = $1", [team!.rows[1]!.id])).rows[0].cells).toEqual(team!.rows[1]!.cells);
  });
  it("takes them away again, and says how many", async () => {
    await make(2);
    expect(await removeTeams(pool)).toEqual({ workspaces: 2, people: 4, kept: 0 });
    expect(await count("app.page")).toBe(0);
    expect(await count('auth."session"')).toBe(0);
  });
  it("signs the cookie as Better Auth does", () => {
    // Worked out apart from this code: printf %s tok | openssl dgst -sha256 -hmac key -binary | base64
    expect(sessionCookie("tok", "key", true)).toBe("__Secure-better-auth.session_token=tok.0gu9JhM8yAA63EOgHlEBwh0H901d7lxYMyFvwF6Eo%2Bo%3D");
  });
});

describe("negative", () => {
  it.each([0, -1, 1.5, 2_001, Number.NaN])("refuses to make %s teams", async (teams) => {
    await expect(make(teams)).rejects.toThrow(RangeError);
    expect(await count("app.workspace")).toBe(0);
  });
  it("leaves no half-made team when one fails", async () => {
    await expect(make(1, { ...SMALL, blocks: -1 })).rejects.toThrow();
    expect(await count("app.workspace") + (await count('auth."user"'))).toBe(0);
  });
  it("never deletes anyone else's, however alike", async () => {
    await make();
    const real = ["w_loadtestX", "wXloadtest_1", "w_real"];
    for (const id of real) await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [id]);
    for (const [id, email] of [["u_loadtest_x", "x@example.com"], ["u_real", `y${MARK_EMAIL}`], ["u_r2", "a@load-testXinvalid"]]) await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, '', $2, true)`, [id, email]);
    await removeTeams(pool);
    expect((await pool.query("SELECT id FROM app.workspace ORDER BY id")).rows.map((r) => r.id).sort()).toEqual([...real].sort());
    expect(await count('auth."user"')).toBe(3);
    await pool.query("DELETE FROM app.workspace");
    await pool.query('DELETE FROM auth."user"');
  });
});

describe("edge cases", () => {
  it("has a plan that doesn't end soon, or the server would email its owner about it", async () => {
    await make();
    expect(await count("app.workspace_plan")).toBe(1);
    expect(await count("app.workspace_plan WHERE plan = 'team' AND comped_until > now() + make_interval(days => $1)", [HISTORY_NOTICE_DAYS + 30])).toBe(1);
  });
  it("leaves a marked workspace that someone real is in, or that has nobody", async () => {
    const [team] = await make();
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_real', '', 'real@example.com', true)`);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, 'u_real', 'guest')", [team!.workspaceId]);
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_loadtest_empty', 'x')");
    expect(await removeTeams(pool)).toEqual({ workspaces: 0, people: 0, kept: 2 });
    expect(await count("app.workspace_member WHERE workspace_id = $1 AND role = 'owner'", [team!.workspaceId])).toBe(1);
    await pool.query("DELETE FROM app.workspace");
    await pool.query('DELETE FROM auth."user"');
  });
  it("removes more than it takes at a time, and nothing when there's nothing", async () => {
    await make(21, { people: 1, pages: 1, blocks: 1, rows: 0 });
    expect(await removeTeams(pool)).toEqual({ workspaces: 21, people: 21, kept: 0 });
    expect(await removeTeams(pool)).toEqual({ workspaces: 0, people: 0, kept: 0 });
  });
  it("marks every workspace and address, and uses a plain cookie without HTTPS", async () => {
    const [team] = await makeTeams({ pool, secret: "s", secure: false, teams: 1, size: SMALL });
    expect(team!.workspaceId.startsWith(MARK)).toBe(true);
    expect(await count('auth."user" WHERE right(email, length($1)) = $1', [MARK_EMAIL])).toBe(2);
    expect(team!.people[0]!.cookie.startsWith("better-auth.session_token=")).toBe(true);
  });
  it("gives a page as many blocks as asked", () => {
    const words = (n: number) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, body(n));
      return textsIn(doc).length;
    };
    expect([words(1), words(40)]).toEqual([1, 40]);
  });
});

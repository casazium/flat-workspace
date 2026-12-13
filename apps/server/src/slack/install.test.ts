import { testDatabase } from "@workspace/db/testing";
import { randomBytes } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { SlackError, type SlackApi } from "./api.ts";
import { connect, connection, connectState, disconnect, openToken, readConnectState, sealToken, STATE_MINUTES } from "./install.ts";

/** A workspace's Slack connection at rest, and the state that ties Slack's answer to who asked (M5 PR 5; decision 0069). */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());
const key = randomBytes(32);

let revoked: string[] = [];
let revokeFails: unknown = null;
const api = { revoke: async (token: string) => (revoked.push(token), revokeFails === null ? undefined : Promise.reject(revokeFails)) } as unknown as SlackApi;
const logged: string[] = [];
const deps = { pool, api, key, log: (m: string) => void logged.push(m) };
let n = 0;
const ids: { one: string; two: string } = { one: "", two: "" };
beforeEach(async () => {
  revoked = [];
  revokeFails = null;
  logged.length = 0;
  await pool.query("DELETE FROM app.slack_install");
  n++;
  ids.one = `w_${n}a`;
  ids.two = `w_${n}b`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'One'), ($2, 'Two')", [ids.one, ids.two]);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'Ada', $1 || '@example.test', true)`, [`u_${n}`]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, 'Ada') ON CONFLICT (user_id) DO UPDATE SET name = 'Ada'", [`u_${n}`]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [ids.one, `u_${n}`]);
});
const asked = (workspaceId = ids.one) => ({ userId: `u_${n}`, workspaceId });
const grant = (token: string, teamId = "T1", teamName = "Acme") => ({ token, teamId, teamName });
const stored = async (workspaceId = ids.one) => (await pool.query<{ token: Buffer; broken_at: Date | null; hold_until: Date | null }>("SELECT token, broken_at, hold_until FROM app.slack_install WHERE workspace_id = $1", [workspaceId])).rows[0];

describe("positive", () => {
  it("keeps the token encrypted, and shows the connection without it", async () => {
    await connect(deps, asked(), grant("xoxb-secret"));
    const row = await stored();
    expect(row!.token.includes("xoxb")).toBe(false);
    expect(openToken(key, ids.one, row!.token)).toBe("xoxb-secret");
    const seen = await connection(pool, ids.one);
    expect(seen).toEqual({ team: "Acme", connectedAt: expect.stringMatching(/^\d{4}-.*Z$/) as string, connectedBy: "Ada", broken: false });
    expect(await connection(pool, ids.two)).toBeNull();
  });

  it("deletes the token and hands it back when disconnected", async () => {
    await connect(deps, asked(), grant("xoxb-1"));
    expect(await disconnect(deps, ids.one)).toBe(true);
    expect([await stored(), revoked]).toEqual([undefined, ["xoxb-1"]]);
  });

  it("mends a broken connection, and starts again from now", async () => {
    await connect(deps, asked(), grant("xoxb-1"));
    await pool.query("UPDATE app.slack_install SET broken_at = now(), hold_until = now() + interval '1 hour', connected_at = now() - interval '9 days'");
    expect((await connection(pool, ids.one))!.broken).toBe(true);
    await connect(deps, asked(), grant("xoxb-2"));
    expect(await stored()).toMatchObject({ broken_at: null, hold_until: null });
    expect(Date.now() - Date.parse((await connection(pool, ids.one))!.connectedAt)).toBeLessThan(60_000);
  });

  it("reads back who asked, for which workspace", () => {
    expect(readConnectState("s", connectState("s", { userId: "zoë", workspaceId: "w/1" }))).toEqual({ userId: "zoë", workspaceId: "w/1" });
  });
});

describe("negative", () => {
  it("doesn't open a token with another key, for another workspace, or changed", () => {
    const sealed = sealToken(key, "w_1", "xoxb-1");
    expect(openToken(randomBytes(32), "w_1", sealed)).toBeNull();
    expect(openToken(key, "w_2", sealed)).toBeNull();
    for (const at of [0, 12, 28, sealed.length - 1]) {
      const changed = Buffer.from(sealed);
      changed[at] = changed[at]! ^ 1;
      expect(openToken(key, "w_1", changed), `byte ${at}`).toBeNull();
    }
    for (const cut of [0, 11, 12, 20, 27]) expect(openToken(key, "w_1", sealed.subarray(0, cut)), `cut at ${cut}`).toBeNull();
  });

  it("refuses a state that is forged, changed, late or signed with another secret", () => {
    const good = connectState("s", { userId: "u", workspaceId: "w" }, 1_000_000);
    const read = (state: string, secret = "s", now = 1_000_000) => readConnectState(secret, state, now);
    expect(read(good, "s", 1_000_000 + STATE_MINUTES * 60_000 - 1)).not.toBeNull();
    expect(read(good, "s", 1_000_000 + STATE_MINUTES * 60_000)).toBeNull();
    expect(read(good, "other")).toBeNull();
    const [, signature] = good.split(".");
    const forged = `${Buffer.from(JSON.stringify(["u", "w2", 9e15])).toString("base64url")}.${signature}`;
    for (const bad of ["", ".", "x.y", forged, good.slice(0, -1), `${good}A`, `.${signature}`]) expect(read(bad), bad).toBeNull();
  });

  it("says there was nothing to disconnect", async () => {
    expect(await disconnect(deps, ids.one)).toBe(false);
    expect(revoked).toEqual([]);
  });

  it("is disconnected even when Slack can't be told, and logs no token", async () => {
    for (const failure of [new SlackError("invalid_auth"), "odd"]) {
      await connect(deps, asked(), grant("xoxb-secret"));
      revokeFails = failure;
      expect(await disconnect(deps, ids.one)).toBe(true);
      expect(await stored()).toBeUndefined();
    }
    expect(logged).toEqual([`Slack's token for ${ids.one} was deleted but not revoked: Slack answered invalid_auth`, `Slack's token for ${ids.one} was deleted but not revoked: unknown error`]);
  });
});

describe("edge cases", () => {
  it("leaves the token alone while another workspace uses the same Slack team, then hands it back", async () => {
    // Slack gives one app one bot token a team.
    await connect(deps, asked(), grant("xoxb-shared"));
    await connect(deps, asked(ids.two), grant("xoxb-shared"));
    await disconnect(deps, ids.one);
    expect(revoked).toEqual([]);
    expect(openToken(key, ids.two, (await stored(ids.two))!.token)).toBe("xoxb-shared");
    await disconnect(deps, ids.two);
    expect(revoked).toEqual(["xoxb-shared"]);
  });

  it("hands the old team's token back when another team is connected, and none when it's the same team", async () => {
    await connect(deps, asked(), grant("xoxb-1"));
    await connect(deps, asked(), grant("xoxb-1"));
    expect(revoked).toEqual([]);
    await connect(deps, asked(), grant("xoxb-2", "T2", "Beta"));
    expect(revoked).toEqual(["xoxb-1"]);
    expect((await connection(pool, ids.one))!.team).toBe("Beta");
  });

  it("keeps the old team's token when another workspace still has that team", async () => {
    await connect(deps, asked(), grant("xoxb-1"));
    await connect(deps, asked(ids.two), grant("xoxb-1"));
    await connect(deps, asked(), grant("xoxb-2", "T2"));
    expect(revoked).toEqual([]);
  });

  it("disconnects one whose token no longer opens, with nothing to hand back", async () => {
    await connect({ ...deps, key: randomBytes(32) }, asked(), grant("xoxb-1"));
    expect(await disconnect(deps, ids.one)).toBe(true);
    expect(revoked).toEqual([]);
  });

  it("seals the same token differently each time", () => {
    expect(sealToken(key, "w", "t").equals(sealToken(key, "w", "t"))).toBe(false);
    expect(openToken(key, "w", sealToken(key, "w", ""))).toBe("");
  });

  it("names nobody once whoever connected it has left", async () => {
    await connect(deps, asked(ids.two), grant("xoxb-1"));
    expect((await connection(pool, ids.two))!.connectedBy).toBeNull();
  });
});

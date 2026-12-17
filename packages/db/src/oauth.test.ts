import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0034 (M6 PR 4a, decision 0085): OAuth for the MCP server. Registered clients; a connection is an
 * api_token row with a client and no secret of its own, and it always expires; codes and token pairs go with it.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const hash = () => createHash("sha256").update(randomBytes(32)).digest();
const insert = (table: string, row: Record<string, unknown>) => {
  const keys = Object.keys(row);
  return q(`INSERT INTO app.${table} (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
};
const CLIENT = "cli_abcdefghijklmnop";
const DOC = "https://agent.example/client.json";
const later = new Date(Date.now() + 86_400_000);
const client = (more: Record<string, unknown> = {}) => insert("oauth_client", { id: CLIENT, name: "Agent", redirect_uris: ["https://agent.example/cb"], registered_from: "10.0.0.1", ...more });
const connection = (id: string, more: Record<string, unknown> = {}) =>
  insert("api_token", { id, workspace_id: "w1", user_id: "cy", name: "Agent", level: "write", expires_at: later, client_kind: "registered", client_id: CLIENT, registered_client: CLIENT, ...more });
const code = (more: Record<string, unknown> = {}) =>
  insert("oauth_code", {
    hash: hash(),
    client_kind: "registered",
    client_id: CLIENT,
    client_name: "Agent",
    redirect_uri: "https://agent.example/cb",
    redirect_sent: true,
    challenge: "A".repeat(43),
    workspace_id: "w1",
    user_id: "cy",
    level: "read",
    expires_in_days: 90,
    created_at: new Date(),
    expires_at: new Date(Date.now() + 60_000),
    ...more,
  });
const pair = (id: string, conn: string, more: Record<string, unknown> = {}) =>
  insert("oauth_grant_token", { id, connection: conn, access_hash: hash(), access_expires: later, refresh_hash: hash(), refresh_expires: later, created_at: new Date(), ...more });
const tokenId = (n: number) => `tok_${String(n).padStart(16, "0")}`;
const pairId = (n: number) => `ogt_${String(n).padStart(16, "0")}`;
const n = async (table: string) => (await q(`SELECT count(*)::int AS n FROM app.${table}`)).rows[0].n as number;

beforeAll(async () => {
  db = await testDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.workspace");
  await q('DELETE FROM auth."user"');
  await q("DELETE FROM app.oauth_client");
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('cy', 'cy', 'cy@example.test', true)`);
  await q("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ('w1', 'cy', 'member', 'cy')");
});

describe("positive", () => {
  it("keeps a registered client and a connection to it, with no hash or prefix of its own", async () => {
    await client();
    await connection(tokenId(1));
    expect((await q("SELECT hash, prefix, client_kind, client_id FROM app.api_token")).rows).toEqual([{ hash: null, prefix: null, client_kind: "registered", client_id: CLIENT }]);
  });

  it("keeps a connection to a client named by its metadata document, with no client row", async () => {
    await connection(tokenId(1), { client_kind: "metadata", client_id: DOC, registered_client: null });
    expect(await n("api_token")).toBe(1);
  });

  it("a connection's codes and token pairs go with it, and with its workspace", async () => {
    await client();
    await connection(tokenId(1));
    await code({ used_at: new Date(), connection: tokenId(1) });
    await pair(pairId(1), tokenId(1));
    await pair(pairId(2), tokenId(1));
    await q("UPDATE app.oauth_grant_token SET rotated_at = now(), replaced = $1 WHERE id = $2", [pairId(2), pairId(1)]);
    await q("DELETE FROM app.api_token");
    expect([await n("oauth_code"), await n("oauth_grant_token")]).toEqual([0, 0]);
    await connection(tokenId(2));
    await pair(pairId(3), tokenId(2));
    await code();
    await q("DELETE FROM app.workspace");
    expect([await n("api_token"), await n("oauth_code"), await n("oauth_grant_token"), await n("oauth_client")]).toEqual([0, 0, 0, 1]);
  });

  it("isn't published to devices", async () => {
    const published = (await q("SELECT tablename FROM pg_publication_tables WHERE pubname = 'powersync' AND schemaname = 'app' AND tablename LIKE 'oauth_%'")).rows;
    expect(published).toEqual([]);
  });
});

describe("negative", () => {
  it("refuses a connection that mixes kinds, has a secret, names another client, or never expires", async () => {
    await client();
    const bad: Array<Record<string, unknown>> = [
      { hash: hash(), prefix: "fw_abcDEF" },
      { client_kind: "metadata", client_id: DOC },
      { client_kind: "metadata", client_id: "http://agent.example/c.json", registered_client: null },
      { client_id: "cli_someoneelse0000000" },
      { expires_at: null },
      { client_kind: "metadata", client_id: DOC, registered_client: null, expires_at: null },
      { client_kind: null },
      { client_kind: "other" },
    ];
    // Each refused by a check (23514), not by something else going wrong.
    const answers: string[] = [];
    for (const [i, more] of bad.entries()) {
      try {
        await connection(tokenId(i), more);
        answers.push(`${JSON.stringify(more)}: accepted`);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "23514") answers.push(`${JSON.stringify(more)}: ${code}`);
      }
    }
    expect(answers).toEqual([]);
    // A token with no client still needs its hash and prefix.
    await expect(insert("api_token", { id: tokenId(99), workspace_id: "w1", user_id: "cy", name: "T", level: "read" })).rejects.toThrow();
  });

  it("won't delete a registered client a connection still names", async () => {
    await client();
    await connection(tokenId(1));
    await expect(q("DELETE FROM app.oauth_client")).rejects.toThrow(/foreign key/);
  });

  it("refuses bad clients, codes and token pairs", async () => {
    for (const more of [{ id: "cli_short" }, { name: "" }, { name: " Agent" }, { name: "a".repeat(101) }, { redirect_uris: [] }, { redirect_uris: Array(11).fill("https://a.example/") }, { registered_from: "" }]) {
      await expect(client(more), JSON.stringify(more)).rejects.toThrow();
    }
    await client();
    for (const more of [{ hash: Buffer.alloc(31) }, { challenge: "short" }, { level: "admin" }, { expires_in_days: 1 }, { expires_at: new Date(0) }, { used_at: new Date() }, { client_kind: "other" }, { client_name: "" }]) {
      await expect(code(more), JSON.stringify(Object.keys(more))).rejects.toThrow();
    }
    await connection(tokenId(1));
    await expect(code({ connection: tokenId(1) })).rejects.toThrow();
    for (const more of [{ access_hash: Buffer.alloc(8) }, { refresh_hash: Buffer.alloc(33) }, { connection: tokenId(9) }]) {
      await expect(pair(pairId(1), tokenId(1), more), JSON.stringify(Object.keys(more))).rejects.toThrow();
    }
    await expect(pair("ogt_bad", tokenId(1))).rejects.toThrow();
  });
});

describe("edge cases", () => {
  it("keeps a client's grant types as one of the two sets, both by default, and a grant without a refresh token only until its access token ends (M7 PR 6f)", async () => {
    await client();
    expect((await q("SELECT grant_types FROM app.oauth_client")).rows[0].grant_types).toEqual(["authorization_code", "refresh_token"]);
    for (const grants of [["refresh_token", "authorization_code"], ["refresh_token"], [], ["authorization_code", "implicit"]]) {
      await expect(q("UPDATE app.oauth_client SET grant_types = $1", [grants]), JSON.stringify(grants)).rejects.toThrow(/check/);
    }
    await q("UPDATE app.oauth_client SET grant_types = ARRAY['authorization_code']");
    await connection(tokenId(1));
    expect((await q("SELECT refreshable FROM app.api_token")).rows[0].refreshable).toBe(true);
    await code();
    expect((await q("SELECT refresh FROM app.oauth_code")).rows[0].refresh).toBe(true);
    await pair(pairId(1), tokenId(1), { refresh_hash: null, access_expires: later, refresh_expires: later });
    await expect(pair(pairId(2), tokenId(1), { refresh_hash: null, refresh_expires: new Date(later.getTime() + 1000) })).rejects.toThrow(/no_refresh/);
    // Two grants without a refresh token don't clash on the unique hash.
    await pair(pairId(3), tokenId(1), { refresh_hash: null, access_expires: later, refresh_expires: later });
    expect(await n("oauth_grant_token")).toBe(2);
  });

  it("two pairs can't share an access or refresh token", async () => {
    await client();
    await connection(tokenId(1));
    const same = hash();
    await pair(pairId(1), tokenId(1), { access_hash: same });
    await expect(pair(pairId(2), tokenId(1), { access_hash: same })).rejects.toThrow(/unique/);
    await pair(pairId(3), tokenId(1), { refresh_hash: same });
    await expect(pair(pairId(4), tokenId(1), { refresh_hash: same })).rejects.toThrow(/unique/);
  });

  it("a pair that took another's place, when deleted, leaves the old one without a successor", async () => {
    await client();
    await connection(tokenId(1));
    await pair(pairId(1), tokenId(1));
    await pair(pairId(2), tokenId(1));
    await q("UPDATE app.oauth_grant_token SET rotated_at = now(), replaced = $1 WHERE id = $2", [pairId(2), pairId(1)]);
    await q("DELETE FROM app.oauth_grant_token WHERE id = $1", [pairId(2)]);
    expect((await q("SELECT replaced FROM app.oauth_grant_token")).rows).toEqual([{ replaced: null }]);
  });

  it("takes clients with 1 and 10 redirects and 100-character names, Unicode included", async () => {
    await client({ name: "🤖".repeat(100), redirect_uris: Array.from({ length: 10 }, (_, i) => `https://a.example/${i}`) });
    await client({ id: "cli_0123456789abcdef_x", name: "A" });
    expect(await n("oauth_client")).toBe(2);
  });

  it("an account that goes takes its codes and connections with it", async () => {
    await client();
    await connection(tokenId(1));
    await pair(pairId(1), tokenId(1));
    await code();
    await q('DELETE FROM auth."user"');
    expect([await n("api_token"), await n("oauth_code"), await n("oauth_grant_token")]).toEqual([0, 0, 0]);
  });
});

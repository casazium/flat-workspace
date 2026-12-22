import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { deleteWorkspace } from "../deletion/deletion.ts";
import { applyUpload } from "./apply.ts";
import { parseUpload } from "./parse.ts";

/** Renaming a workspace through the upload queue (decision 0129), against a real database. */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
async function person(ws?: string, role = "member", removed = false): Promise<string> {
  const id = `u_${++n}`;
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [id]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $1)", [id]);
  if (ws !== undefined) await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)", [ws, id, role, removed]);
  return id;
}
async function workspace(name = "Lab"): Promise<string> {
  const id = `w_${++n}`;
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [id, name]);
  return id;
}
type Data = Record<string, unknown>;
const op = (id: string, data: Data, table = "workspace", kind = "PATCH") => ({ op: kind, table, id, data, metadata: JSON.stringify({ opId: `op_${++n}`, createdAt: Date.now() }) });
const upload = async (actor: string, ...ops: ReturnType<typeof op>[]) => (await applyUpload(pool, actor, parseUpload({ installId: "i1", ops }), {})).results.map((r) => r.status);
const row = async (id: string) => (await pool.query<{ name: string; links_enabled: boolean }>("SELECT name, links_enabled FROM app.workspace WHERE id = $1", [id])).rows[0]!;

describe("positive", () => {
  it.each(["owner", "admin"])("lets an %s rename it, stored tidily", async (role) => {
    const [ws, other] = [await workspace(), await workspace("Other")];
    expect(await upload(await person(ws, role), op(ws, { name: "  Cafe\u0301   Lab " }))).toEqual(["applied"]);
    expect((await row(ws)).name).toBe("Caf\u00e9 Lab");
    expect((await row(other)).name).toBe("Other");
  });

  it("takes a rename and the switch for links in one change", async () => {
    const ws = await workspace();
    expect(await upload(await person(ws, "owner"), op(ws, { name: "Both", links_enabled: 0 }))).toEqual(["applied"]);
    expect(await row(ws)).toEqual({ name: "Both", links_enabled: false });
  });
});

describe("negative", () => {
  it("refuses members and guests, and tells outsiders and the removed it isn't there", async () => {
    const ws = await workspace();
    for (const role of ["member", "guest"]) expect(await upload(await person(ws, role), op(ws, { name: "Mine" }))).toEqual(["rejected:forbidden"]);
    expect(await upload(await person(), op(ws, { name: "Mine" }))).toEqual(["rejected:not_found"]);
    expect(await upload(await person(ws, "owner", true), op(ws, { name: "Mine" }))).toEqual(["rejected:not_found"]);
    expect((await row(ws)).name).toBe("Lab");
  });

  it("refuses a name that can't be, holding back only what the same upload writes to that workspace after it", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    for (const name of ["", "  ", null, 5, "a\u0007b", "\u200b", "x".repeat(201)]) expect(await upload(owner, op(ws, { name })), JSON.stringify(name)).toEqual(["rejected:invalid"]);
    expect((await row(ws)).name).toBe("Lab");
    const other = await workspace("Other");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [other, owner]);
    expect(await upload(owner, op(ws, { name: "" }), op(ws, { name: "Held" }), op(other, { name: "Fine" }))).toEqual(["rejected:invalid", "skipped:dependency", "applied"]);
    expect(await upload(owner, op(ws, { name: "Good" }))).toEqual(["applied"]);
    expect((await row(ws)).name).toBe("Good");
  });

  it("changes neither when one of the two in a change is refused", async () => {
    const ws = await workspace();
    expect(await upload(await person(ws, "owner"), op(ws, { links_enabled: 0, name: "" }))).toEqual(["rejected:invalid"]);
    expect(await row(ws)).toEqual({ name: "Lab", links_enabled: true });
  });

  it("refuses one in a deleted workspace", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    await deleteWorkspace(pool, ws, owner, "Lab");
    expect(await upload(owner, op(ws, { name: "Back" }))).toEqual(["rejected:not_found"]);
  });
});

describe("edge cases", () => {
  it("keeps the last of several, back to the first name included, with a database written between them", async () => {
    const ws = await workspace("A");
    const owner = await person(ws, "owner");
    const database = op(`p_${++n}`, { workspace_id: ws, parent_id: null, scope: "workspace", title: "D", icon: null, sort_key: "a", kind: "database" }, "page", "PUT");
    const key = `p_${String(++n).padStart(22, "0")}`;
    const property = op(key, { database_id: database.id, position: "a", property: JSON.stringify({ id: key, name: "Kind", version: 0, deletedAt: null, type: "text" }) }, "database_property", "PUT");
    const results = await upload(owner, op(ws, { name: "B" }), database, property, op(ws, { name: "A" }));
    expect(results).toEqual(["applied", "applied", "applied", "applied"]);
    expect((await row(ws)).name).toBe("A");
  });

  it("renames two workspaces in one upload, each its own", async () => {
    const [one, two] = [await workspace("One"), await workspace("Two")];
    const owner = await person(one, "owner");
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [two, owner]);
    expect(await upload(owner, op(one, { name: "Uno" }), op(two, { name: "Dos" }))).toEqual(["applied", "applied"]);
    expect([(await row(one)).name, (await row(two)).name]).toEqual(["Uno", "Dos"]);
  });
});

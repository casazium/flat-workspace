import { testDatabase } from "@workspace/db/testing";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AGENT_ACTION_DAYS, pruneAgentActions } from "./activity.ts";

/** The activity list keeps what agents did for AGENT_ACTION_DAYS (decision 0081). */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());
beforeEach(async () => {
  await pool.query("DELETE FROM app.workspace");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
});
const action = (daysAgo: number) =>
  pool.query("INSERT INTO app.agent_action (workspace_id, via, key, action, at) VALUES ('w1', 'chat', 'c_1', 'create_page', now() - make_interval(secs => $1::double precision * 86400))", [daysAgo]);
const left = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.agent_action")).rows[0]!.n;

describe("positive", () => {
  it("deletes actions past the days kept and keeps the rest", async () => {
    await action(AGENT_ACTION_DAYS + 1);
    await action(1);
    expect(await pruneAgentActions(pool)).toBe(1);
    expect(await left()).toBe(1);
  });
});

describe("negative", () => {
  it("deletes nothing when nothing is that old, or there's nothing at all", async () => {
    expect(await pruneAgentActions(pool)).toBe(0);
    await action(AGENT_ACTION_DAYS - 1);
    expect(await pruneAgentActions(pool)).toBe(0);
    expect(await left()).toBe(1);
  });
});

describe("edge cases", () => {
  it("goes a batch at a time until all are gone, including a full last batch", async () => {
    for (let i = 0; i < 4; i++) await action(AGENT_ACTION_DAYS + 5);
    expect(await pruneAgentActions(pool, { batch: 2 })).toBe(4);
    expect(await left()).toBe(0);
    // A minute short of the days kept is kept.
    await action(AGENT_ACTION_DAYS - 1 / 1440);
    expect(await pruneAgentActions(pool)).toBe(0);
  });
});

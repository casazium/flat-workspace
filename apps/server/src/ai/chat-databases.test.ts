import { AiError, chatPrompt, CLAIMED_TURN, dayOf, PROMISED_TURN, rowsAreMissing, scriptedProvider, todayLine, type Provider, type Step, type StreamRequest, type ToolCall, type Turn } from "@workspace/ai";
import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { memberAccess } from "@workspace/sync/access";
import { startPageServer, type PageServer } from "@workspace/sync/server";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CHAT_TOOLS, OLDER_CHAT_TOOLS } from "../agent/specs.ts";
import { callerOf, createPage, getDatabase, getRows, type DatabasePreview, type ToolDeps } from "../agent/tools.ts";
import { RESERVATION_MINUTES } from "./meter.ts";
import { AI_OFF, buildApp } from "../app.ts";
import { syncBodies } from "../imports/bodies.ts";
import { createInvite } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { ensureWorkspaceOn } from "../plans/testing.ts";
import { PRODUCT_NAME } from "../product.ts";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { answerLimit, GARBLED_AFTER, NOT_ASKED_PRIVATE, nothingPrivate, ONE_COLUMN, OWN_ANSWER_MS, PROPOSE_FIRST, PROPOSED_ALREADY, PROPOSED_OTHERWISE, PRIVATE_OFF_TABLE, PRIVATE_ONLY, PRIVATE_TABLE_ONLY, sharesRows } from "./chat.ts";

/**
 * A database asked for in chat (decision 0158), over the real routes with a scripted model: one card, nothing written
 * before Apply, and everything then. What was asked for in Private is never offered where others see it, in any form.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const WS = "w_chat_db";
const config = { ...AI_OFF, managedKey: "sk-managed-test-0000000000", keyKey: randomBytes(32) };
const USAGE = [{ model: "claude-opus-5-5", input: 300, output: 50, cacheRead: 0, cacheWrite: 0 }];

/** The model's turns, in order: each request takes the next; past the end, it answers "done". */
let script: Array<(request: StreamRequest) => readonly Step[]> = [];
const asked: StreamRequest[] = [];
const providerFor = (): Provider => {
  return scriptedProvider((r) => {
    asked.push(r);
    const next = script.shift();
    return next ? next(r) : [{ text: "done" }, { stop: "end", usage: USAGE }];
  }, ["claude-opus-5-5", "claude-haiku-5-5"]);
};
const say = (text: string): ((r: StreamRequest) => readonly Step[]) => () => [{ text }, { stop: "end", usage: USAGE }];
let calls = 0;
const call = (name: string, input: unknown): ToolCall => ({ id: `call_${++calls}`, name, input });
const use = (...called: ToolCall[]): ((r: StreamRequest) => readonly Step[]) => () => [{ stop: "end", usage: USAGE, calls: called }];

let sync: PageServer;
let app: FastifyInstance;
let tools: ToolDeps;
let bodies: ReturnType<typeof syncBodies>;

type Person = { id: string; cookie: () => string; call: (method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown, headers?: Record<string, string>) => Promise<LightMyRequestResponse> };
let count = 0;
async function signedIn(role: "owner" | "admin" | "member" | "guest"): Promise<Person> {
  const n = ++count;
  const email = `chatdb${n}@example.test`;
  const jar = new Map<string, string>();
  const raw = async (method: string, url: string, payload: unknown, headers: Record<string, string> = {}) => {
    const h: Record<string, string> = { "x-real-ip": `10.9.0.${n}`, origin: ORIGIN, ...headers };
    if (jar.size > 0) h["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await app.inject({ method: method as "GET", url, headers: h, ...(payload === undefined ? {} : { payload: payload as object }) });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, WS, { role });
  await raw("POST", "/api/invites/start", { invite: secret });
  await raw("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await raw("POST", "/api/auth/sign-in/email-otp", { email, otp: code });
  expect((await raw("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Person ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { id, cookie: () => [...jar].map(([k, v]) => `${k}=${v}`).join("; "), call: (method, url, body, headers = {}) => raw(method, url, body, { "x-workspace-id": WS, ...headers }) };
}

let owner: Person;
let member: Person;
const lines = (res: LightMyRequestResponse) =>
  res.body
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown> & { type: string });
const of = (events: ReturnType<typeof lines>, type: string) => events.filter((e) => e.type === type);
let chats = 0;
const chatId = () => `chat_${++chats}_xxxxxxxx`;
const SHOWS = { "x-chat-shows": "database" };
/** Asks as a tab of this release does; `headers` for another. */
const ask = (who: Person, text: string, over: Record<string, unknown> = {}, headers: Record<string, string> = SHOWS) => who.call("POST", "/api/ai/chat", { chatId: chatId(), pageId: null, messages: [{ role: "user", text }], ...over }, headers);
let keys = 0;
const key = () => `key_${++keys}_kkkkkkkk`;
/** A page made by someone through the tools, with text. */
const page = async (who: Person, markdown = "One\n\nTwo", over: { private?: boolean; title?: string } = {}) =>
  (await createPage(tools, await callerOf(pool, { userId: who.id, workspaceId: WS, level: "write", agent: { via: "chat", key: "seed" }, privateAllowed: true }), { title: over.title ?? "Plan", markdown, idempotencyKey: key(), ...over })).pageId;
/** A database that is there already, made through the upload path: the workspace's, or someone's own. */
let seeds = 0;
async function seeded(isPrivate = false, who: Person = member): Promise<{ databaseId: string }> {
  const databaseId = `p_seed_${++seeds}`;
  const op = { op: "PUT", table: "page", id: databaseId, data: { workspace_id: WS, parent_id: null, scope: isPrivate ? "private" : "workspace", title: "Seeded", sort_key: `m${seeds}`, kind: "database" } } as const;
  expect((await applyUpload(pool, who.id, { installId: "seed", ops: [{ ...op, opId: `seed.${seeds}`, createdAt: Date.now(), hash: hashOp(op) } as Op] })).results.map((r) => r.status)).toEqual(["applied"]);
  return { databaseId };
}
/** The tool results the model was given in its last request. */
const resultsSent = () => (asked.at(-1)!.turns.filter((t) => t.role === "tool") as Array<Extract<Turn, { role: "tool" }>>).flatMap((t) => t.results);

beforeAll(async () => {
  sync = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5 });
  bodies = syncBodies({ url: sync.url, secret: DEV_SECRET, timeoutMs: 10_000 });
  tools = { pool, bodies };
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, bodies, ai: { config, providerFor } });
  await ensureWorkspaceOn(pool, WS, "Acme");
  owner = await signedIn("owner");
  member = await signedIn("member");
}, 120_000);
afterAll(async () => {
  await app.close();
  await sync.stop();
  await db.drop();
});
beforeEach(async () => {
  await pool.query("DELETE FROM app.ai_usage");
  await pool.query("DELETE FROM app.ai_month_total");
  await pool.query("DELETE FROM app.ai_setting");
  await pool.query("DELETE FROM app.ai_person_setting");
  await pool.query("DELETE FROM app.notification WHERE kind = 'ai_limit'");
  await pool.query("DELETE FROM app.ai_notice");
  script = [];
  asked.length = 0;
});

const CSV = "Name,City\nAda,Oslo\nBo,\"Bergen, Vest\"";
/** Its last row's quote is never closed. */
const BAD = 'Name,City\nAda,Oslo\nBo,"Bergen';
const table = (over: Record<string, unknown> = {}) => call("create_database", { title: "People", csv: CSV, ...over });
type Card = { id: string; tool: string; input: Record<string, unknown>; preview: DatabasePreview & Record<string, unknown> };
const cardsOf = (res: LightMyRequestResponse) => of(lines(res), "proposal").map((e) => e["proposal"] as Card);
const said = () => resultsSent().map((r) => (r.error ? r.content : "ok"));
const apply = (who: Person, card: Pick<Card, "tool" | "input">, idempotencyKey = key()) => who.call("POST", "/api/ai/apply", { chatId: chatId(), tool: card.tool, input: card.input, idempotencyKey });
const count_ = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [WS])).rows[0]!.n;
const readBack = async (who: Person, databaseId: string) => {
  const caller = await callerOf(pool, { userId: who.id, workspaceId: WS, level: "read", agent: { via: "chat", key: "seed" }, privateAllowed: true });
  return { ...(await getDatabase(tools, caller, { databaseId })), ...(await getRows(tools, caller, { databaseId })) };
};
/** The workspace's own AI service, which reads Private pages only of those who allow it. */
const ownAi = () => pool.query("INSERT INTO app.ai_setting (workspace_id, mode, model, endpoint_url, updated_by) VALUES ($1, 'endpoint', 'small', 'https://ai.example.test/v1', $2)", [WS, owner.id]);

describe("positive", () => {
  it("is shown as one card, makes nothing before Apply, then all of it, and can be added to in the next answer", async () => {
    const pageId = await page(member);
    const before = await count_();
    script = [use(table({ parentId: pageId })), say("I've proposed it.")];
    const events = lines(await ask(member, "a table of people under this page", { pageId }));
    expect(events.map((e) => e.type)).toEqual(["step", "proposal", "text", "done"]);
    const card = events[1]!["proposal"] as Card;
    expect(card).toEqual({
      id: expect.stringMatching(/^pr_/),
      tool: "create_database",
      input: { parentId: pageId, title: "People", csv: CSV, hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      preview: { parent: { id: pageId, title: "Plan" }, private: false, title: "People", table: { titleColumn: "Name", columns: [{ name: "City", type: "text" }], rows: [{ title: "Ada", values: ["Oslo"] }, { title: "Bo", values: ["Bergen, Vest"] }], count: 2 } },
    });
    expect(JSON.parse(resultsSent()[0]!.content)).toMatchObject({ proposed: card.id, note: expect.stringContaining("Nothing has changed yet") });
    expect(await count_()).toBe(before);
    const id = key();
    const [first, again] = [await apply(member, card, id), await apply(member, card, id)];
    expect([first.statusCode, again.statusCode, again.json()]).toEqual([200, 200, first.json()]);
    expect(await count_()).toBe(before + 3);
    const databaseId = (first.json() as { pageId: string }).pageId;
    expect(first.json()).toEqual({ pageId: databaseId });
    expect((await readBack(owner, databaseId)).rows.map((r) => r.title)).toEqual(["Ada", "Bo"]);
    // The next answer is told what it made, without the hash, and can add to it.
    script = [use(call("create_row", { databaseId, title: "Cy" })), say("Proposed.")];
    const next = await ask(member, "", { messages: [{ role: "user", text: "a table" }, { role: "assistant", text: "Proposed.", proposals: [{ tool: "create_database", input: card.input, state: "applied", made: databaseId }] }, { role: "user", text: "add Cy to it" }] });
    expect(cardsOf(next)).toMatchObject([{ tool: "create_row", preview: { database: { id: databaseId, title: "People" } } }]);
    const [turn, result] = asked.at(-2)!.turns.slice(1, 3) as [Extract<Turn, { role: "assistant" }>, Extract<Turn, { role: "tool" }>];
    expect(turn.calls).toMatchObject([{ name: "create_database", input: { parentId: pageId, title: "People", csv: CSV } }]);
    expect(Object.keys(turn.calls![0]!.input as object)).not.toContain("hash");
    expect(result.results[0]!.content).toContain(`Its id: ${databaseId}.`);
  });

  it("goes back to the model with what to mend, and the mended one is offered", async () => {
    script = [use(table({ csv: BAD })), use(table()), say("Proposed.")];
    expect(cardsOf(await ask(member, "a table of people")).map((c) => c.preview.table.count)).toEqual([2]);
    expect(said()).toEqual([expect.stringMatching(/^a quoted value in row 2 after the column names is never closed/), "ok"]);
  });

  it("asks once about a table of one column, and offers it when it is sent again", async () => {
    const list = table({ csv: "Fruit\nApple\nPear" });
    script = [use(list, table({ title: "Others", csv: "Nut\nHazel" })), use(list, table({ title: "Others", csv: "Nut\nHazel" })), say("Proposed.")];
    expect(cardsOf(await ask(member, "lists of fruit and nuts")).map((c) => [c.preview.title, c.preview.table.columns])).toEqual([["People", []], ["Others", []]]);
    expect(said()).toEqual([ONE_COLUMN, ONE_COLUMN, "ok", "ok"]);
  });

  it("is made in Private when asked there, though the yes comes as text and the parent as none", async () => {
    script = [use(table({ private: "True", parentId: "None" })), say("Proposed.")];
    const [card] = cardsOf(await ask(member, "a private table"));
    expect([card!.input["private"], card!.preview.private]).toEqual([true, true]);
    const { pageId: made } = (await apply(member, card!)).json() as { pageId: string };
    expect((await pool.query("SELECT DISTINCT scope, owner_id FROM app.page WHERE id = $1 OR parent_id = $1", [made])).rows).toEqual([{ scope: "private", owner_id: member.id }]);
  });
});

/** A small model loses count of the rows it writes (decision 0179). */
describe("a table with a few rows fewer than were asked for", () => {
  const people = (n: number, over: Record<string, unknown> = {}) => table({ csv: ["Name,Age", ...Array.from({ length: n }, (_, i) => `Person ${i + 1},${30 + i}`)].join("\n"), ...over });
  const books = (n: number, over: Record<string, unknown> = {}) => table({ title: "Books", csv: ["Book,Year", ...Array.from({ length: n }, (_, i) => `Book ${i + 1},${1900 + i}`)].join("\n"), ...over });
  const shown = (res: LightMyRequestResponse) => cardsOf(res).map((c) => `${c.preview["title"]} ${c.preview.table?.count ?? "page"}${c.preview.private ? " private" : ""}`);
  const ended = (res: LightMyRequestResponse) => lines(res).at(-1);
  const failing = (code: "unavailable" | "key") => () => {
    throw new AiError(code, "gone");
  };
  const TEN = "a table of 10 people";
  const DONE = { type: "done", stop: "end" };

  it("positive: goes back once, and only the whole one is offered", async () => {
    script = [use(people(9)), use(people(10)), say("Here are 10 people.")];
    const res = await ask(member, TEN);
    expect([shown(res), said(), ended(res)]).toEqual([["People 10"], [rowsAreMissing(9, 1), "ok"], DONE]);
    // It reads how many it made.
    expect(resultsSent().at(-1)!.content).toContain('"rows":10');
  });

  it("negative: the first is offered when no other comes, and the end is told as it was", async () => {
    for (const next of [say("I've added the table to your workspace."), say("")]) {
      asked.length = 0;
      script = [use(people(9)), next, say("")];
      const res = await ask(member, TEN);
      expect([shown(res), ended(res)]).toEqual([["People 9"], DONE]);
      // Its words aren't taken for a claim of something never proposed.
      expect(asked.flatMap((r) => r.turns)).not.toContainEqual(CLAIMED_TURN);
    }
    script = [use(people(9)), failing("unavailable")];
    const failed = await ask(member, TEN);
    expect([shown(failed), ended(failed)]).toEqual([["People 9"], expect.objectContaining({ type: "error", code: "unavailable" })]);
    const unread = (): readonly Step[] => [{ stop: "garbled", usage: USAGE, raw: "create_database(" }];
    script = [use(people(9)), unread, unread];
    const garbled = await ask(member, TEN);
    expect([shown(garbled), ended(garbled)]).toEqual([["People 9"], { type: "error", code: "garbled", message: GARBLED_AFTER }]);
  });

  it("negative: nothing is offered where AI can't be used any more", async () => {
    script = [use(people(9)), failing("key")];
    const res = await ask(member, TEN);
    expect([shown(res), ended(res)]).toEqual([[], expect.objectContaining({ type: "error", code: "key" })]);
  });

  it("negative: a table with as many or more is offered as it comes, and so is one with far fewer", async () => {
    for (const n of [10, 11, 5]) {
      script = [use(people(n)), say("Done.")];
      const res = await ask(member, TEN);
      expect([shown(res), said()]).toEqual([[`People ${n}`], ["ok"]]);
    }
  });

  it("edge case: asks no second time, and takes the next unless it has fewer still", async () => {
    for (const [first, second, offered] of [[9, 9, 9], [8, 9, 9], [9, 12, 12], [9, 3, 9]] as const) {
      script = [use(people(first)), use(people(second)), say("Done.")];
      const res = await ask(member, TEN);
      expect([shown(res), said()]).toEqual([[`People ${offered}`], [rowsAreMissing(first, 10 - first), "ok"]]);
    }
  });

  it("edge case: knows the table by its title or its first line, and loses no other beside it", async () => {
    script = [use(people(9)), use(people(10, { title: "Staff" })), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["Staff 10"]);
    // Its first two lines, under another title, with fewer rows still.
    script = [use(people(9)), use(people(3, { title: "Staff" })), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["People 9"]);
    script = [use(people(9)), use(books(10, { title: " PEOPLE" })), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["PEOPLE 10"]);
    // In the same calls, and in later ones; a second one short is offered as it is.
    script = [use(people(9), books(3)), use(people(10)), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["Books 3", "People 10"]);
    script = [use(people(9), people(9, { title: "Others" })), use(books(3)), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["Others 9", "Books 3", "People 9"]);
  });

  it("edge case: another table with the same columns is no second try", async () => {
    const others = (n: number, over: Record<string, unknown> = {}) => table({ title: "Suppliers", csv: ["Name,Age", ...Array.from({ length: n }, (_, i) => `Supplier ${i + 1},${i + 1}`)].join("\n"), ...over });
    for (const n of [5, 25]) {
      script = [use(people(9)), use(others(n)), say("Done.")];
      expect(shown(await ask(member, TEN))).toEqual([`Suppliers ${n}`, "People 9"]);
    }
    script = [use(people(9)), use(others(5), people(10)), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["Suppliers 5", "People 10"]);
    script = [use(people(9)), use(others(5, { private: true })), say("Done.")];
    expect(shown(await ask(member, `${TEN}, and a private one`))).toEqual(["Suppliers 5 private", "People 9"]);
  });

  it("edge case: a Private one isn't given up for a shared one, though another Private table came between", async () => {
    const other = table({ title: "Staff", csv: "Name,Age\nBo,1", private: true });
    for (const [title, offered] of [["People", []], ["Guests", ["Guests 10"]]] as const) {
      script = [use(people(9, { private: true })), use(other), use(people(10, { title })), say("Done.")];
      expect(shown(await ask(member, "a private table of 10 people"))).toEqual(["Staff 1 private", ...offered, "People 9 private"]);
    }
  });

  it("edge case: a table in a code block is known by its first two lines too", async () => {
    const fenced = (n: number, name: string, title: string) => table({ title, csv: ["```csv", "Name,Age", ...Array.from({ length: n }, (_, i) => `${name} ${i},1`), "```"].join("\n") });
    script = [use(fenced(9, "Ann", "People")), use(fenced(5, "Bo", "Suppliers")), use(fenced(10, "Ann", "Staff")), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["Suppliers 5", "Staff 10"]);
  });

  it("edge case: the first is kept while its second try is refused for a Private one that waits", async () => {
    const broken = table({ title: "Contacts", csv: "Who,Phone\nAda", private: true });
    const contacts = table({ title: "Contacts", csv: "Who,Phone\nAda,1", private: true });
    script = [use(people(9), broken), use(people(10)), say("Done.")];
    expect(shown(await ask(member, `${TEN}, and a private one`))).toEqual(["People 9"]);
    script = [use(people(9), broken), use(people(10)), use(contacts), say("Done.")];
    expect(shown(await ask(member, `${TEN}, and a private one`))).toEqual(["Contacts 1 private", "People 9"]);
  });

  it("edge case: a shared one is still offered beside a Private page", async () => {
    script = [use(people(9), call("create_page", { title: "Notes", markdown: "Mine alone.\n\nAnd more.", private: true })), say("Done.")];
    expect(shown(await ask(member, `${TEN}, and a private page with my notes`)).sort()).toEqual(["Notes page private", "People 9"]);
  });

  it("edge case: a Private one is asked about too, and comes nowhere others see it", async () => {
    const PRIVATE = "a private table of 10 people";
    script = [use(people(9, { private: true })), use(people(10)), use(people(10, { private: true })), say("Done.")];
    expect(shown(await ask(member, PRIVATE))).toEqual(["People 10 private"]);
    // Refused where others see it, the second leaves the first, whether its title is the same or only its first line.
    for (const title of ["People", "Staff"]) {
      script = [use(people(9, { private: true })), use(people(10, { title })), say("Done.")];
      expect(shown(await ask(member, PRIVATE))).toEqual(["People 9 private"]);
    }
    // Nor under another title and with other people.
    script = [use(people(9, { private: true })), use(books(10)), say("Done.")];
    expect(shown(await ask(member, PRIVATE))).toEqual(["People 9 private"]);
    // Private only the second time: the first isn't offered in its place.
    script = [use(people(9)), use(people(2, { private: true })), say("Done.")];
    expect(shown(await ask(member, TEN))).toEqual(["People 2 private"]);
  });

  it("edge case: the first isn't offered to others once it was refused as Private", async () => {
    await pool.query("INSERT INTO app.ai_setting (workspace_id, mode, model, endpoint_url, updated_by) VALUES ($1, 'endpoint', 'small', 'https://ai.example.test/v1', $2)", [WS, owner.id]);
    script = [use(people(9)), use(people(10, { private: true })), say("I can't.")];
    const res = await ask(member, TEN);
    expect([shown(res), said()]).toEqual([[], [rowsAreMissing(9, 1), PRIVATE_OFF_TABLE]]);
  });
});

describe("negative", () => {
  it("a tab opened before the release is never sent a card it can't show, nor told of the tool", async () => {
    for (const headers of [{}, { "x-chat-shows": "" }, { "x-chat-shows": "databases" }] as Array<Record<string, string>>) {
      script = [use(table()), say("I can't.")];
      const events = lines(await ask(member, "a table", {}, headers));
      expect(of(events, "proposal")).toEqual([]);
      expect(said()).toEqual(['There is no tool called "create_database".']);
      expect([asked.at(-1)!.system, asked.at(-1)!.tools]).toEqual([`${chatPrompt({ app: PRODUCT_NAME, databases: false, families: false })}\n${todayLine(dayOf(undefined, new Date()))}`, OLDER_CHAT_TOOLS]);
      expect(`${asked.at(-1)!.system}${JSON.stringify(asked.at(-1)!.tools)}`).not.toContain("create_database");
    }
    script = [say("Hello.")];
    await ask(member, "hi", {}, { "x-chat-shows": "maps, database" });
    expect([asked.at(-1)!.system, asked.at(-1)!.tools]).toEqual([`${chatPrompt({ app: PRODUCT_NAME, databases: true, families: false })}\n${todayLine(dayOf(undefined, new Date()))}`, CHAT_TOOLS]);
  });

  it("Apply refuses one without its hash, changed since it was shown, or damaged, and makes nothing", async () => {
    script = [use(table()), say("Proposed.")];
    const [card] = cardsOf(await ask(member, "a table"));
    const before = await count_();
    const { hash: _hash, ...bare } = card!.input;
    const answer = async (input: Record<string, unknown>) => { const r = await apply(member, { tool: "create_database", input }); return [r.statusCode, (r.json() as { code: string }).code]; };
    expect(await answer(bare)).toEqual([409, "changed"]);
    expect(await answer({ ...card!.input, csv: CSV.replace("Oslo", "Bodø") })).toEqual([409, "changed"]);
    expect(await answer({ ...card!.input, csv: BAD })).toEqual([400, "invalid"]);
    expect(await count_()).toBe(before);
  });

  it("Apply refuses someone made a guest or removed since, and a parent trashed since", async () => {
    const pageId = await page(member);
    script = [use(table({ parentId: pageId })), say("Proposed.")];
    const [card] = cardsOf(await ask(member, "a table here", { pageId }));
    const before = await count_();
    const role = (sql: string) => pool.query(`UPDATE app.workspace_member SET ${sql} WHERE workspace_id = $1 AND user_id = $2`, [WS, member.id]);
    await role("role = 'guest'");
    expect((await apply(member, card!)).statusCode).toBe(403);
    await role("role = 'member', removed_at = now()");
    expect((await apply(member, card!)).statusCode).toBeGreaterThanOrEqual(400);
    await role("removed_at = NULL");
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [pageId]);
    expect((await apply(member, card!)).statusCode).toBe(404);
    expect(await count_()).toBe(before);
    await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [pageId]);
    expect((await apply(member, card!)).statusCode).toBe(200);
  });
});

describe("negative: a Private database isn't offered elsewhere", () => {
  it("says how to allow it, and then offers it nowhere others see, however it is asked for", async () => {
    await ownAi();
    const parentId = await page(member);
    script = [use(table({ private: "true" })), use(table(), table({ private: "false" }), table({ parentId }), table({ title: "Other", csv: "Name,City\nAda,Oslo\n" })), say("I couldn't.")];
    const events = lines(await ask(member, "a private table"));
    expect(of(events, "proposal")).toEqual([]);
    expect(of(events, "private")).toEqual([{ type: "private" }]);
    // The last is the same table under another title, a line longer: later rounds offer others nothing at all.
    expect(said()).toEqual([PRIVATE_OFF_TABLE, PRIVATE_ONLY, PRIVATE_ONLY, PRIVATE_ONLY, PRIVATE_ONLY]);
  });

  it("sent back for a slip in its CSV, it can't return at the top, as Markdown on an open page, as a page, or as rows", async () => {
    const [open, mine] = [await page(owner), await page(member, "x", { private: true })];
    const { databaseId } = await seeded();
    const { databaseId: own } = await seeded(true);
    for (const place of [{ private: true }, { parentId: mine }]) {
      const forms = [
        table({ title: "Else", csv: "Person,Town\nAda,Oslo" }),
        call("append_to_page", { pageId: open, markdown: "| Name | City |\n| --- | --- |\n| Ada | Oslo |" }),
        call("create_page", { title: "Folk", markdown: "Ada lives in Oslo.\n\nBo lives in Bergen." }),
        call("create_row", { databaseId, title: "Ada" }),
      ];
      script = [use(table({ csv: BAD, ...place })), ...forms.map((f) => use(f)), use(call("create_row", { databaseId: own, title: "Mine" }), call("append_to_page", { pageId: mine, markdown: "Ada" })), use(table(place)), use(forms[1]!), say("Done.")];
      const cards = cardsOf(await ask(member, "a private table"));
      // What only the person sees is offered; and once the table itself is, so is what others may see.
      expect(cards.map((c) => c.tool)).toEqual(["create_row", "edit_page", "create_database", "edit_page"]);
      expect(cards[2]!.preview.private).toBe(true);
      expect(said()).toEqual([expect.stringContaining("never closed"), ...forms.map(() => PRIVATE_TABLE_ONLY), "ok", "ok", "ok", "ok"]);
    }
  });

  it("the same title or table is refused for others in the same round, whichever comes first, and as a page's text", async () => {
    const secret = table({ private: true });
    script = [use(table({ title: "Else" }), secret, table({ csv: "A,B\n1,2" }), call("create_page", { title: "Folk", markdown: CSV })), say("Proposed.")];
    expect(cardsOf(await ask(member, "a private table")).map((c) => c.preview.private)).toEqual([true]);
    expect(said()).toEqual([PRIVATE_ONLY, "ok", PRIVATE_ONLY, PRIVATE_ONLY]);
  });

  it("a Private page refused doesn't come back as a database, nor a Private database as a page", async () => {
    await ownAi();
    script = [use(call("create_page", { title: "Diary", markdown: "Secret\n\nthings", private: true })), use(table({ title: "Log" })), say("No.")];
    expect(cardsOf(await ask(member, "a private page"))).toEqual([]);
    expect(said().at(-1)).toBe(PRIVATE_ONLY);
    script = [use(table({ private: true })), use(call("create_page", { title: "Log", markdown: "Secret\n\nthings" })), say("No.")];
    expect(cardsOf(await ask(member, "a private table"))).toEqual([]);
    expect(said().at(-1)).toBe(PRIVATE_ONLY);
  });

  it("asked about for its one column, or too broken to read, it is still held", async () => {
    const [open, mine] = [await page(owner), await page(member, "x", { private: true })];
    const text = call("append_to_page", { pageId: open, markdown: "Apple" });
    script = [use(table({ parentId: mine, csv: "Fruit\nApple" })), use(text, table({ csv: "Fruit\nApple" })), say("No.")];
    expect(cardsOf(await ask(member, "a private list"))).toEqual([]);
    expect(said()).toEqual([ONE_COLUMN, PRIVATE_TABLE_ONLY, PRIVATE_ONLY]);
    for (const raw of ['{"title":"P","private":true,"csv":"a "b""}', `{\\"parentId\\":\\"${mine}\\",\\"csv\\":\\"a`]) {
      script = [() => [{ stop: "garbled", usage: USAGE, raw }], use(text), use(table({ private: true })), use(text), say("Done.")];
      expect(cardsOf(await ask(member, "a private table")).map((c) => c.tool), raw).toEqual(["create_database", "edit_page"]);
    }
    // One that didn't say Private holds nothing back.
    script = [() => [{ stop: "garbled", usage: USAGE, raw: '{"title":"P","csv":"a "b""}' }], use(text), say("Done.")];
    expect(cardsOf(await ask(member, "a table"))).toHaveLength(1);
  });

  it("Apply doesn't put it where others see it once its page was moved out of Private, or the page it was switched from into it", async () => {
    const mine = await page(member, "x", { private: true });
    script = [use(table({ parentId: mine })), say("Proposed.")];
    const [card] = cardsOf(await ask(member, "a table under my private page"));
    await pool.query("UPDATE app.page SET scope = 'workspace', owner_id = NULL WHERE id = $1", [mine]);
    const before = await count_();
    expect((await apply(member, card!)).json()).toMatchObject({ code: "invalid", error: expect.stringContaining("isn't private") });
    const shared = await page(member);
    script = [use(table({ parentId: shared })), say("Proposed.")];
    const [other] = cardsOf(await ask(member, "a table under this", { pageId: shared }));
    await pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [shared, member.id]);
    expect((await apply(member, { ...other!, input: { ...other!.input, parentId: null, private: false, from: shared } })).json()).toMatchObject({ code: "invalid", error: expect.stringContaining("one of your Private pages now") });
    expect(await count_()).toBe(before + 1);
  });
});

describe("edge cases", () => {
  it("a shared table and other changes are offered beside a Private one, and after one refused that wasn't Private", async () => {
    const pageId = await page(member);
    const text = call("append_to_page", { pageId, markdown: "Words" });
    script = [use(table({ private: true }), table({ title: "Ours", csv: "A,B\nx,y" }), text), use(table({ title: "Third", csv: BAD })), use(text, table({ title: "Third", csv: "C,D\nx,y" })), say("Proposed.")];
    expect(cardsOf(await ask(member, "tables")).map((c) => [c.tool, c.preview.private])).toEqual([["create_database", true], ["create_database", false], ["edit_page", false], ["edit_page", false], ["create_database", false]]);
  });

  it("forgets what was held with the answer", async () => {
    await ownAi();
    script = [use(table({ private: true })), say("I can't.")];
    await ask(member, "a private table");
    script = [use(table()), say("Proposed.")];
    expect(cardsOf(await ask(member, "then one for everyone"))).toHaveLength(1);
  });

  it("an answer that reaches its length limit runs no half-written call, and says so by how it stopped", async () => {
    script = [() => [{ text: "Here it is" }, { stop: "limit", usage: USAGE, calls: [table()] }]];
    const events = lines(await ask(member, "a table of 200 rows"));
    expect(events.map((e) => e.type)).toEqual(["text", "done"]);
    expect(events.at(-1)).toEqual({ type: "done", stop: "limit" });
  });

  it("leaves out an earlier database the person can't open now, and takes one of the greatest length back", async () => {
    const { databaseId } = await seeded(true, owner);
    script = [say("Hello.")];
    const res = await ask(member, "", { messages: [{ role: "user", text: "a" }, { role: "assistant", text: "b", proposals: [{ tool: "create_database", input: { title: "Hers", csv: "x", hash: "h" }, state: "applied", made: databaseId }] }, { role: "user", text: "c" }] });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(asked.at(-1)!.turns)).not.toContain("Hers");
    const csv = `Name,N\n${"Ada,1\n".repeat(16_000)}`;
    const long = await ask(member, "", { messages: [{ role: "user", text: "a" }, { role: "assistant", text: "b", proposals: [{ tool: "create_database", input: { title: "Long", csv, hash: "h" }, state: "open" }] }, { role: "user", text: "c" }] });
    expect(long.statusCode).toBe(200);
    expect(JSON.stringify(asked.at(-1)!.turns)).toContain("Long");
    expect(JSON.stringify(asked.at(-1)!.turns).length).toBeLessThan(5_000);
  });
});

describe("negative: a Private table refused for anything", () => {
  const elsewhere = async () => {
    const open = await page(owner);
    return { open, text: call("append_to_page", { pageId: open, markdown: "| Ada | Oslo |" }) };
  };

  it("isn't offered to others next, whatever it was refused for and however Private was said", async () => {
    const { text } = await elsewhere();
    const mine = await page(member, "x", { private: true });
    const { databaseId } = await seeded(true);
    for (const slip of [{ parentId: databaseId }, { parentId: ` ${mine} `, title: "" }, { parentId: `fw-page:${mine}`, title: "" }, { parentId: mine, title: "" }, { private: "only me" }, { private: 1 }, { private: true, parentId: "p_nothing" }]) {
      script = [use(table(slip)), use(table(), text, table({ title: "Else", csv: "Q,R\nx,y" })), say("No.")];
      expect(cardsOf(await ask(member, "a private table")), JSON.stringify(slip)).toEqual([]);
      expect(said()).toEqual([expect.any(String), PRIVATE_ONLY, PRIVATE_TABLE_ONLY, PRIVATE_TABLE_ONLY]);
    }
  });

  it("nor when Private isn't allowed and only the page it goes under told", async () => {
    const mine = await page(member, "x", { private: true });
    await ownAi();
    script = [use(table({ parentId: mine })), use(table()), say("No.")];
    expect(cardsOf(await ask(member, "a table there"))).toEqual([]);
  });

  it("nor is a page put under one of the person's Private databases, and then at the top", async () => {
    const { databaseId } = await seeded(true);
    const it_ = { title: "Diary", markdown: "Secret\n\nthings" };
    for (const again of [it_, { title: "Notes", markdown: "Other words\n\nof the same" }]) {
      script = [use(call("create_page", { ...it_, parentId: databaseId })), use(call("create_page", again)), say("No.")];
      expect(cardsOf(await ask(member, "a page in there"))).toEqual([]);
      expect(said()).toEqual([expect.stringContaining("pages go under pages"), PRIVATE_ONLY]);
    }
  });

  it("nor as a shared page's new title, while the person's own page can be renamed", async () => {
    const { open } = await elsewhere();
    const mine = await page(member, "x", { private: true });
    script = [use(table({ private: true, csv: BAD })), use(call("rename_page", { pageId: open, title: "Ada of Oslo" }), call("rename_page", { pageId: mine, title: "Mine" })), say("No.")];
    expect(cardsOf(await ask(member, "a private table")).map((c) => c.input["pageId"])).toEqual([mine]);
    expect(said().slice(1)).toEqual([PRIVATE_TABLE_ONLY, "ok"]);
  });

  it("each waits for its own: another offered in Private, in either order, doesn't free it", async () => {
    const { text } = await elsewhere();
    const [bad, other] = [table({ title: "Salaries", private: true, csv: BAD }), table({ title: "Other", private: true, csv: "A,B\nx,y" })];
    for (const both of [[bad, other], [other, bad]]) {
      script = [use(...both), use(text), use(table({ title: "Salaries", private: true })), use(text), say("Done.")];
      expect(cardsOf(await ask(member, "two private tables")).map((c) => c.preview.title ?? c.tool)).toEqual(["Other", "Salaries", "edit_page"]);
    }
    // Two of one shape, or of one title, asked for at once.
    for (const [a, b] of [[{ title: "Pay 2024", csv: 'Name,Pay\nAda,"9' }, { title: "Pay 2025", csv: "Name,Pay\nBo,1" }], [{ title: "Team", csv: 'Name,Pay\nAda,"9' }, { title: "Team", csv: "Name,City\nBo,Oslo" }]]) {
      script = [use(table({ ...a, private: true }), table({ ...b, private: true })), use(text), use(table({ ...b, title: "Else", csv: "Q,R\n1,2", private: true })), use(text), say("No.")];
      expect(cardsOf(await ask(member, "two private tables")).map((c) => c.tool)).toEqual(["create_database", "create_database"]);
    }
    // One offer frees one table, the nearest.
    script = [use(table({ title: "Pay 2024", private: true, csv: 'Name,Pay\nAda,"9' }), table({ title: "Pay 2025", private: true, csv: 'Name,Pay\nBo,"9' })), use(table({ title: "Pay 2025", private: true, csv: "Name,Pay\nBo,9" })), use(text), use(table({ title: "Pay 2024", private: true, csv: "Name,Pay\nAda,9" })), use(text), say("Done.")];
    expect(cardsOf(await ask(member, "two private tables")).map((c) => c.preview.title ?? c.tool)).toEqual(["Pay 2025", "Pay 2024", "edit_page"]);
    // Known by its columns, too, when it comes back under another title.
    script = [use(bad), use(table({ title: "Pay", private: true })), use(text), say("Done.")];
    expect(cardsOf(await ask(member, "a private table"))).toHaveLength(2);
  });

  it("refused again, it still waits from the first time", async () => {
    const { text } = await elsewhere();
    const bad = table({ private: true, csv: BAD });
    script = [use(bad), use(bad, text), say("No.")];
    expect(cardsOf(await ask(member, "a private table"))).toEqual([]);
  });

  it("too broken to read, it is known by the tool's name or its table, quoted or not, or by not being a page", async () => {
    const { text } = await elsewhere();
    for (const raw of ['{"title":"Notes","markdown":"x"}\n{"title":"Salaries","private":true,', '{"title":"Markdown fans","private":true,"cs', '{"name":"create_database","arguments":{"title":"P","private":true,', '{title:"P",private:true,csv:"Name,City', '{"title":"P","private":true,']) {
      script = [() => [{ stop: "garbled", usage: USAGE, raw }], use(text), say("No.")];
      expect(cardsOf(await ask(member, "a private table")), raw).toEqual([]);
      expect(said()).toEqual([PRIVATE_TABLE_ONLY]);
    }
    // Known to be a database, it isn't what a Private page brings back.
    script = [() => [{ stop: "garbled", usage: USAGE, raw: '{"private":true,"csv":"A' }], use(call("create_page", { title: "Mine", markdown: "Some\n\nwords", private: true })), use(text), say("No.")];
    expect(cardsOf(await ask(member, "a private table")).map((c) => c.tool)).toEqual(["create_page"]);
  });

  it("the same table for others beside it in one round isn't offered, where only its page said Private", async () => {
    const mine = await page(member, "x", { private: true });
    for (const both of [[table({ parentId: mine }), table()], [table(), table({ parentId: mine })]]) {
      script = [use(...both), say("Proposed.")];
      expect(cardsOf(await ask(member, "a table there")).map((c) => c.preview.private)).toEqual([true]);
    }
  });
});

describe("edge cases: what a Private table doesn't hold back", () => {
  it("a call that couldn't be read, back whole as a database, frees a shared page; a page asked for its text still waits", async () => {
    const shared = call("create_page", { title: "Ours", markdown: "Shared\n\nwords" });
    script = [() => [{ stop: "garbled", usage: USAGE, raw: '{"title":"P","private":true,' }], use(table({ private: true }), shared), say("Proposed.")];
    expect(cardsOf(await ask(member, "a private table and a shared page")).map((c) => c.preview.private)).toEqual([true, false]);
    script = [use(call("create_page", { title: "Diary", markdown: "", private: true })), use(table({ private: true }), shared), say("No.")];
    expect(cardsOf(await ask(member, "a private page")).map((c) => c.tool)).toEqual(["create_database"]);
  });

  it("no in any of its words isn't Private: a slip there holds nothing back", async () => {
    const pageId = await page(member);
    for (const no of [false, "false", "No", null, "", "none", 0, "n/a", "undefined", "public", "workspace", "False.", [], {}]) {
      // Not the limit on questions a minute.
      await pool.query("DELETE FROM app.ai_usage");
      script = [use(table({ private: no, csv: BAD })), use(call("append_to_page", { pageId, markdown: "Words" })), say("Done.")];
      expect(cardsOf(await ask(member, "a table")), String(no)).toHaveLength(1);
    }
  });
});

describe("edge cases: calls too broken to read, that ask for no table", () => {
  it("a reader, or a page that comes back whole under its Private page, holds nothing back after", async () => {
    const [open, mine] = [await page(owner), await page(member, "x", { private: true })];
    const shared = [call("append_to_page", { pageId: open, markdown: "Words" }), call("create_page", { title: "Ours", markdown: "Shared\n\nwords" })];
    const diary = { title: "Diary", markdown: "csv: a\n\nsecret things" };
    for (const [raw, again] of [
      [`{"parentId":"${mine}","cursor":"a"b"}`, call("list_pages", { parentId: mine })],
      [`{"parentId":"${mine}","title":"My "big" day"`, call("create_page", { ...diary, parentId: mine })],
      ['{"private":true,"markdown":"csv: a "b""}', call("create_page", { ...diary, private: true })],
      [`{"parentId":"${mine}","title":"My "big" table"`, table({ parentId: mine })],
    ] as const) {
      script = [() => [{ stop: "garbled", usage: USAGE, raw }], use(again), use(...shared), say("Done.")];
      expect(cardsOf(await ask(member, "something")).slice(-2).map((c) => [c.tool, c.preview["title"]]), raw).toEqual([["edit_page", undefined], ["create_page", "Ours"]]);
    }
  });

  it("an older tab's model is never told to make a database", async () => {
    const { pageId } = { pageId: await page(owner) };
    script = [() => [{ stop: "garbled", usage: USAGE, raw: '{"title":"P","private":true,"x' }], use(call("append_to_page", { pageId, markdown: "Words" })), say("Done.")];
    await ask(member, "a private page", {}, {});
    expect(said().join()).not.toContain("create_database");
  });
});

describe("another's Private page as the place", () => {
  it("negative: is answered just as one that doesn't exist, now and after", async () => {
    const hers = await page(owner, "x", { private: true });
    const answers = [];
    for (const parentId of [hers, "p_nothing_at_all"]) {
      script = [use(table({ parentId })), use(table()), say("Done.")];
      const cards = cardsOf(await ask(member, "a table there"));
      answers.push([said(), cards.length]);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(answers[0]![1]).toBe(1);
  });

  it("positive: under one's own Private database, the way that works is said, and taken", async () => {
    const { databaseId } = await seeded(true);
    script = [use(table({ parentId: databaseId })), use(table({ private: true })), say("Done.")];
    expect(cardsOf(await ask(member, "a table there")).map((c) => c.preview.private)).toEqual([true]);
    expect(said()[0]).toContain("leave out parentId, with private true");
  });
});

type PageCard = { id: string; tool: string; input: Record<string, unknown>; preview: { title: string; private: boolean; parent: { id: string; title: string } | null } };
const FAMILY = { "x-chat-shows": "database, family" };
const cards = (res: LightMyRequestResponse) => of(lines(res), "proposal").map((e) => e["proposal"] as PageCard);
/** The id of the nth card the model was told of so far. */
const proposed = (n: number) => (resultsSent().map((r) => (r.error ? null : (JSON.parse(r.content) as { proposed?: string }).proposed ?? null)).filter((it) => it !== null)[n]!);
const newPage = (title: string, over: Record<string, unknown> = {}) => call("create_page", { title, markdown: `Words about ${title}\n\nMore of them`, ...over });
/** One made under whichever card came nth. */
const inside = (n: number, title: string, over: Record<string, unknown> = {}) => (r: StreamRequest) => use(newPage(title, { parentId: proposed(n), ...over }))(r);
const applies = (who: Person, input: Record<string, unknown>) => who.call("POST", "/api/ai/apply", { chatId: chatId(), tool: "create_page", input, idempotencyKey: key() });

describe("positive: a page and the pages inside it, in one answer (decision 0173)", () => {
  it("proposes each inside the last by its card's id, writes nothing, and each can be applied once the one above is", async () => {
    const before = (await pool.query("SELECT 1 FROM app.page")).rowCount;
    script = [use(newPage("LLMs")), inside(0, "Llama"), inside(1, "Llama 4"), say("Three.")];
    const [outer, child, grandchild] = cards(await ask(member, "a page on LLMs with pages in it", {}, FAMILY));
    expect(child).toMatchObject({ input: { parentId: null, under: outer!.id, title: "Llama" }, preview: { parent: { id: outer!.id, title: "LLMs" }, private: false } });
    expect(grandchild).toMatchObject({ input: { under: child!.id }, preview: { parent: { title: "Llama" } } });
    expect((await pool.query("SELECT 1 FROM app.page")).rowCount).toBe(before);
    const top = (await applies(member, outer!.input)).json() as { pageId: string };
    const { under: _under, ...input } = child!.input;
    const made = await applies(member, { ...input, parentId: top.pageId });
    expect(made.statusCode).toBe(200);
    expect((await pool.query("SELECT parent_id, scope FROM app.page WHERE id = $1", [(made.json() as { pageId: string }).pageId])).rows).toEqual([{ parent_id: top.pageId, scope: "workspace" }]);
  });

  it("finds the page above by its title when they are proposed together", async () => {
    script = [use(newPage("LLMs"), newPage("Llama", { parentId: " llms " }), newPage("GPT", { parentId: "LLMs" })), say("Three.")];
    const [outer, ...children] = cards(await ask(member, "a page with pages in it", {}, FAMILY));
    expect(children.map((c) => [c.preview.title, c.input["under"]])).toEqual([["Llama", outer!.id], ["GPT", outer!.id]]);
  });

  it("keeps the pages inside a Private one Private, though the model doesn't say so", async () => {
    script = [use(newPage("Mine", { private: true })), inside(0, "Deeper"), say("Two.")];
    const [, child] = cards(await ask(member, "a private page with a page in it", {}, FAMILY));
    expect(child).toMatchObject({ input: { private: true }, preview: { private: true } });
  });
});

describe("negative: a page and the pages inside it", () => {
  it("doesn't put a Private page inside one others will see", async () => {
    script = [use(newPage("Ours")), inside(0, "Mine", { private: true }), say("One.")];
    expect(cards(await ask(member, "pages", {}, FAMILY)).map((c) => c.preview.title)).toEqual(["Ours"]);
    expect(resultsSent().at(-1)).toMatchObject({ error: true });
  });

  it("isn't told of or given to a tab that can't show it", async () => {
    script = [use(newPage("LLMs")), inside(0, "Llama"), say("One.")];
    expect(cards(await ask(member, "pages"))).toHaveLength(1);
    expect(asked.at(-1)!.system).not.toContain("`proposed` id");
    expect(resultsSent()[0]!.content).not.toContain("takes parentId");
    expect(resultsSent().at(-1)).toMatchObject({ error: true });
  });

  it("doesn't take a card's id from another answer, or a title two of them have", async () => {
    script = [use(newPage("LLMs"))];
    const [outer] = cards(await ask(member, "a page", {}, FAMILY));
    script = [use(newPage("Llama", { parentId: outer!.id }))];
    expect(cards(await ask(member, "another", {}, FAMILY))).toEqual([]);
    script = [use(newPage("Twin", { markdown: "One thing\n\nand more" }), newPage("Twin", { markdown: "Another thing\n\nand more" })), use(newPage("Child", { parentId: "Twin" }))];
    expect(cards(await ask(member, "twins", {}, FAMILY)).map((c) => c.preview.title)).toEqual(["Twin", "Twin"]);
  });

  it("applies nothing under a page that was only proposed, whatever a tab sends", async () => {
    expect((await applies(member, { parentId: "pr_nothing", title: "T", markdown: "x" })).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe("edge cases: a page and the pages inside it", () => {
  it("still takes a page that is there already as the one above, before a proposed one", async () => {
    const parentId = await page(member, "One", { title: "Plan" });
    script = [use(newPage("LLMs")), use(newPage("Llama", { parentId }))];
    const [, child] = cards(await ask(member, "pages", {}, FAMILY));
    expect(child!.input).toMatchObject({ parentId });
    expect(child!.input).not.toHaveProperty("under");
  });

  it("carries on in a later question, with what was proposed given back without the card's id", async () => {
    script = [say("Yes.")];
    const messages = [{ role: "user", text: "pages" }, { role: "assistant", text: "Proposed.", proposals: [{ tool: "create_page", state: "open", input: { parentId: null, under: "pr_gone", title: "Llama", markdown: "x" } }] }, { role: "user", text: "good" }];
    expect((await ask(member, "", { messages }, FAMILY)).statusCode).toBe(200);
    expect(JSON.stringify(asked.at(-1)!.turns)).toContain("Llama");
    expect(JSON.stringify(asked.at(-1)!.turns)).not.toContain("pr_gone");
  });
});

describe("edge cases: a slow answer from the workspace's own model (decision 0173)", () => {
  async function quickly(over: { answerMs?: number; stillHereMs?: number }) {
    const clocks: Array<number | undefined> = [];
    const quick = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, bodies, ai: { config, providerFor: (_mode, _key, _url, ms) => (clocks.push(ms), providerFor()), ...over } });
    const res = await quick.inject({ method: "POST", url: "/api/ai/chat", headers: { origin: ORIGIN, cookie: member.cookie(), "x-workspace-id": WS, "x-real-ip": "10.9.1.3" }, payload: { chatId: chatId(), pageId: null, messages: [{ role: "user", text: "Take your time" }] } });
    await quick.close();
    return { res, clocks };
  }

  it("has ten minutes, and three where the answer is paid for", async () => {
    expect((["endpoint", "managed", "anthropic-key", "openai-key"] as const).map(answerLimit)).toEqual([600_000, 180_000, 180_000, 180_000]);
    // Or a request could be charged as abandoned while its answer is still written.
    expect(RESERVATION_MINUTES * 60_000).toBeGreaterThan(OWN_ANSWER_MS);
    await ownAi();
    script = [() => [{ text: "slow", delayMs: 20_000 }, { stop: "end", usage: USAGE }]];
    const { res, clocks } = await quickly({ answerMs: 300 });
    expect(lines(res)).toEqual([{ type: "error", code: "time", message: expect.stringContaining("longer than ten minutes") }]);
    expect(clocks).toEqual([600_000]);
  });

  it("sends blank lines while the model is silent, which end with the answer", async () => {
    script = [() => [{ text: "slow", delayMs: 400 }, { stop: "end", usage: USAGE }]];
    const { res } = await quickly({ stillHereMs: 50 });
    expect(res.body).toMatch(/^\n{2,}/);
    expect(lines(res).map((l) => l.type)).toEqual(["text", "done"]);
    script = [say("quick")];
    expect((await quickly({ stillHereMs: 5_000 })).res.body.split("\n").filter((l) => l === "")).toHaveLength(1);
  });
});

describe("negative: a page meant to go inside a Private one isn't offered where others see it", () => {
  const seen = (res: LightMyRequestResponse) => cards(res).map((c) => [c.preview.title, c.preview.private]);
  const again = (title: string) => newPage(title);
  const outer = (over: Record<string, unknown> = {}) => newPage("Plans", { private: true, ...over });
  const inner = () => newPage("Salaries", { parentId: "Plans" });

  it("when the one above came back for its text, whichever was written first", async () => {
    for (const first of [() => [outer({ markdown: "" }), inner()], () => [inner(), outer({ markdown: "" })]]) {
      script = [use(...first()), use(outer(), again("Salaries")), use(again("Salaries")), say("Done.")];
      expect(seen(await ask(member, "a private page of plans with salaries in it", {}, FAMILY))).toEqual([["Plans", true]]);
      expect(resultsSent().filter((r) => r.content === PRIVATE_ONLY)).toHaveLength(2);
    }
  });

  it("when it is deeper down, and all were written in the wrong order", async () => {
    script = [use(newPage("Bonuses", { parentId: "Salaries" }), inner(), outer()), use(again("Bonuses"), again("Salaries")), say("Done.")];
    expect(seen(await ask(member, "private pages", {}, FAMILY))).toEqual([["Plans", true]]);
  });

  it("when two pages have the title it names, or it names none that is there", async () => {
    script = [use(outer(), outer({ markdown: "Other plans\n\nand more" })), use(inner()), use(again("Salaries")), say("Done.")];
    expect(seen(await ask(member, "private pages", {}, FAMILY))).toEqual([["Plans", true], ["Plans", true]]);
    script = [use(outer()), use(newPage("Salaries", { parentId: "pr_misread" })), use(again("Salaries")), say("Done.")];
    expect(seen(await ask(member, "private pages", {}, FAMILY))).toEqual([["Plans", true]]);
  });

  it("nor a database named for the same place", async () => {
    script = [use(outer(), table({ parentId: "Plans" })), use(table()), say("Done.")];
    // It goes inside the Private page (decision 0182); made again with no place, it isn't offered to others.
    expect(seen(await ask(member, "a private page with a table in it", {}, FAMILY))).toEqual([["Plans", true], ["People", true]]);
    expect(resultsSent().at(-1)).toMatchObject({ error: true });
  });

  it("edge case: it is offered as Private once the one above is there, and pages for others go on as before", async () => {
    script = [use(outer({ markdown: "" }), inner()), use(outer(), inner()), use(newPage("Ours")), say("Three.")];
    expect(seen(await ask(member, "a private page of plans with salaries in it, and one for all", {}, FAMILY))).toEqual([["Plans", true], ["Salaries", true], ["Ours", false]]);
    // With nothing Private asked for, a page above that isn't there is only explained.
    script = [use(newPage("Child", { parentId: "Plans" }), newPage("Plans")), use(newPage("Child", { parentId: "Plans" })), say("Two.")];
    expect(seen(await ask(member, "pages", {}, FAMILY))).toEqual([["Plans", false], ["Child", false]]);
    expect(resultsSent()[0]).toMatchObject({ error: true, content: expect.stringContaining(PROPOSE_FIRST) });
  });
});

describe("a small model's slips with pages inside a page (decision 0174; each seen of gpt-oss:20b)", () => {
  const PROMPT = "Create a page titled LLMs with a short introduction. Inside it, add three child pages.";
  const seen = (res: LightMyRequestResponse) => cards(res).map((c) => [c.preview.title, c.preview.parent?.title ?? null, c.preview.private]);
  const notes = () => resultsSent().map((r) => r.content);

  it("positive: the outer page has a short id, and each page inside it tells of that one, not of its own", async () => {
    script = [use(newPage("LLMs")), use(newPage("How", { parentId: "pr_1" })), use(newPage("Which", { parentId: " PR_1 " })), use(newPage("Deep", { parentId: "How" })), say("Four.")];
    expect(seen(await ask(member, PROMPT, {}, FAMILY))).toEqual([["LLMs", null, false], ["How", "LLMs", false], ["Which", "LLMs", false], ["Deep", "How", false]]);
    expect(resultsSent().map((r) => (JSON.parse(r.content) as { proposed: string }).proposed)).toEqual(["pr_1", "How", "Which", "Deep"]);
    for (const note of notes().slice(0, 3)) expect(note).toContain('inside \\"LLMs\\" takes parentId \\"pr_1\\"');
    for (const note of notes()) expect(note).not.toMatch(/pr_[0-9a-f]{8}-/);
  });

  it("positive: a stray private beside pages for others is left out, or asked about once, and the rest still come", async () => {
    await ownAi();
    script = [use(newPage("LLMs")), use(newPage("How", { parentId: "pr_1", private: true })), use(newPage("Which", { private: true })), use(newPage("Which", { parentId: "pr_1" })), use(newPage("Uses", { parentId: "pr_1" })), say("Four.")];
    const res = await ask(member, PROMPT, {}, FAMILY);
    expect(seen(res)).toEqual([["LLMs", null, false], ["How", "LLMs", false], ["Which", "LLMs", false], ["Uses", "LLMs", false]]);
    expect(notes()).toContain(NOT_ASKED_PRIVATE);
    expect(of(lines(res), "private")).toEqual([]);
    // The person is told of the two it called so, and of no other.
    expect(cards(res).map((c) => (c.preview as { saidPrivate?: boolean }).saidPrivate ?? false)).toEqual([false, true, true, false]);
  });

  it("positive: an earlier answer's short ids aren't given back, since this answer's pages have the same ones", async () => {
    script = [say("Yes.")];
    const messages = [{ role: "user", text: "Make LLMs" }, { role: "assistant", text: "I proposed [LLMs](fw-page:pr_1) (pr_1), and `pr_2` waits." }, { role: "user", text: "Now cats" }];
    await ask(member, "", { messages }, FAMILY);
    expect(asked[0]!.turns.filter((t) => t.role === "assistant").map((t) => (t as { text?: string }).text)).toEqual(["I proposed [LLMs], and that page waits."]);
  });

  it("positive: a page proposed again is refused, saying which there are, and those missing still come", async () => {
    script = [use(newPage("LLMs")), use(newPage("How", { parentId: "pr_1" })), use(newPage("how ", { parentId: "pr_1", markdown: `${(newPage("How").input as { markdown: string }).markdown}.` }), newPage("LLMs")), use(newPage("Which", { parentId: "pr_1" })), say("Three.")];
    expect(seen(await ask(member, PROMPT, {}, FAMILY)).map(([title]) => title)).toEqual(["LLMs", "How", "Which"]);
    expect(notes().filter((n) => n.startsWith(PROPOSED_ALREADY))).toEqual(Array(2).fill(expect.stringContaining('"LLMs" (pr_1), "How" (pr_2, inside pr_1).')));
  });

  it("negative: once a database is kept for Private, a page called Private isn't asked about or let through", async () => {
    await ownAi();
    script = [use(newPage("LLMs")), use({ ...newPage("Pay"), name: "create_database", input: { title: "Pay", csv: "Name,Pay\nAnn,3\n", private: true } }), use(newPage("Notes", { private: true })), use(newPage("Notes")), say("One.")];
    expect(seen(await ask(member, PROMPT, {}, FAMILY)).map(([title]) => title)).toEqual(["LLMs"]);
    expect(notes()).not.toContain(NOT_ASKED_PRIVATE);
  });

  it("negative: one with other words is asked about once, and is a second card if it is made again", async () => {
    const other = () => use(newPage("LLMs", { markdown: "Due in April\n\nFor all" }));
    script = [use(newPage("LLMs", { markdown: "Due in March\n\nFor all" })), other(), other(), say("Two.")];
    expect(cards(await ask(member, "Create two pages, both titled LLMs", {}, FAMILY)).map((c) => (c.preview as unknown as { markdown: string }).markdown.slice(0, 12))).toEqual(["Due in March", "Due in April"]);
    expect(notes().filter((n) => n.startsWith(PROPOSED_OTHERWISE))).toHaveLength(1);
    // A model that lost count goes on; two asked about in the same calls are both only asked about.
    script = [use(newPage("LLMs")), use(newPage("LLMs", { markdown: "A\n\nB" }), newPage("LLMs", { markdown: "C\n\nD" })), use(newPage("Cats")), say("Two.")];
    expect(seen(await ask(member, "Create two pages", {}, FAMILY)).map(([title]) => title)).toEqual(["LLMs", "Cats"]);
  });

  it("negative: Private asked for in any words, earlier or now, or in another language, is kept as before", async () => {
    await ownAi();
    const child = () => newPage("How", { parentId: "pr_1", private: true });
    for (const text of ["Create a page with a private one in it", "Create the page and one just for me", "Erstelle eine Seite und eine nur f\u00fcr mich", "\u521b\u5efa\u9875\u9762"]) {
      script = [use(newPage("LLMs")), use(child()), use(newPage("How", { parentId: "pr_1" })), say("One.")];
      const res = await ask(member, text, {}, FAMILY);
      expect(seen(res).map(([title]) => title), text).toEqual(["LLMs"]);
      expect(of(lines(res), "private"), text).toHaveLength(1);
    }
    script = [use(newPage("LLMs")), use(child()), say("One.")];
    const messages = [{ role: "user", text: "Keep what I write in Private" }, { role: "user", text: PROMPT }];
    expect(seen(await ask(member, "", { messages }, FAMILY)).map(([title]) => title)).toEqual(["LLMs"]);
  });

  it("negative: nor after an earlier answer, whose words may come from a Private page", async () => {
    await ownAi();
    script = [use(newPage("LLMs")), use(newPage("How", { parentId: "pr_1", private: true })), use(newPage("How", { parentId: "pr_1" })), say("One.")];
    const messages = [{ role: "user", text: "Read the plan and sum it up" }, { role: "assistant", text: "Ann leaves in March." }, { role: "user", text: PROMPT }];
    const res = await ask(member, "", { messages }, FAMILY);
    expect([seen(res).map(([title]) => title), of(lines(res), "private").length]).toEqual([["LLMs"], 1]);
  });

  it("negative: nor beside a database meant for Private in the same calls, nor under a page that is there", async () => {
    await ownAi();
    script = [use(newPage("LLMs")), use({ ...newPage("Pay"), name: "create_database", input: { title: "Pay", csv: "Name,Pay\nAnn,3\n", private: true } }, newPage("Notes", { parentId: "pr_1", private: true })), say("One.")];
    const res = await ask(member, PROMPT, {}, FAMILY);
    expect(seen(res).map(([title]) => title)).toEqual(["LLMs"]);
    const plan = await page(member, "Plan");
    script = [use(newPage("LLMs")), use(newPage("How", { parentId: plan, private: true })), say("One.")];
    expect(seen(await ask(member, PROMPT, {}, FAMILY)).map(([title]) => title)).toEqual(["LLMs"]);
    expect(notes()).not.toContain(NOT_ASKED_PRIVATE);
  });

  it("edge cases: under a card there is none of, it is asked about; and the same words stay for a Private copy, other words for a second page", async () => {
    await ownAi();
    script = [use(newPage("LLMs")), use(newPage("How", { parentId: "pr_9", private: true })), say("One.")];
    await ask(member, PROMPT, {}, FAMILY);
    expect(notes()).toContain(NOT_ASKED_PRIVATE);
    await pool.query("DELETE FROM app.ai_setting");
    script = [use(newPage("Notes")), use(newPage("Notes", { private: true })), use(newPage("Notes", { private: true, markdown: "Put\n\nright" })), use(newPage("Notes", { private: true, markdown: "Put\n\nright" })), say("Three.")];
    expect(seen(await ask(member, PROMPT, {}, FAMILY)).map(([, , mine]) => mine)).toEqual([false, true, true]);
  });

  it("edge cases: a page whose title another has, or that says nothing, is named by its short id, and a miss lists them", async () => {
    script = [use(newPage("Q1")), use(newPage("Q1", { parentId: "pr_1" })), use(newPage("None", { parentId: "pr_1" })), use(newPage("Jan", { parentId: "Q1" })), say("Three.")];
    await ask(member, PROMPT, {}, FAMILY);
    expect(resultsSent().slice(0, 3).map((r) => (JSON.parse(r.content) as { proposed: string }).proposed)).toEqual(["pr_1", "pr_2", "pr_3"]);
    expect(notes()[3]).toContain('Proposed so far: "Q1" (pr_1), "Q1" (pr_2, inside pr_1), "None" (pr_3, inside pr_1).');
  });

  it("negative: nor is it left out before any page for others, beside a Private one, or where Private may be read", async () => {
    // This AI may read Private: the words may come from there.
    script = [use(newPage("LLMs")), use(newPage("How", { parentId: "pr_1", private: true })), use(newPage("How", { parentId: "pr_1" })), say("One.")];
    expect(seen(await ask(member, PROMPT, {}, FAMILY)).map(([title]) => title)).toEqual(["LLMs"]);
    await ownAi();
    script = [use(newPage("LLMs", { private: true })), use(newPage("LLMs")), say("None.")];
    const res = await ask(member, PROMPT, {}, FAMILY);
    expect([seen(res), of(lines(res), "private").length]).toEqual([[], 1]);
  });

  it("edge cases: said to be Private twice, it is believed; and the same title elsewhere or twice at once is no repeat", async () => {
    await ownAi();
    script = [use(newPage("LLMs")), use(newPage("How", { private: true })), use(newPage("How", { private: true })), use(newPage("How", { parentId: "pr_1" })), say("One.")];
    const res = await ask(member, PROMPT, {}, FAMILY);
    expect([seen(res).length, of(lines(res), "private").length]).toEqual([1, 1]);
    await pool.query("DELETE FROM app.ai_setting");
    script = [use(newPage("Notes")), use(newPage("Notes", { parentId: "pr_1" })), use(newPage("Week"), newPage("Week", { markdown: "Other\n\nwords" })), say("Four.")];
    expect(seen(await ask(member, PROMPT, {}, FAMILY)).map(([title, parent]) => [title, parent])).toEqual([["Notes", null], ["Notes", "Notes"], ["Week", null], ["Week", null]]);
  });

  it("edge cases: what surely asks for nothing Private", () => {
    for (const text of [PROMPT, "Make a page called Team handbook with four pages in it and more", "a page titled \u201cTeam goals\u201d and one inside it", "add a page about caf\u00e9s".replace("\u00e9", "e"), "a page with \u201cquotes\u201d and 3 \ud83c\udfe0"]) expect(nothingPrivate(text), text).toBe(true);
    for (const text of ["", "LLMs", "the salary page", "only I may read the page", "don't let others see the page", "a page with na\u00efve words", "the page \u9875", "my secrets and more", "keep the page hidden", "a page called Team-only notes and more", "a page called Team bonuses with the amounts, and lock it", "a page called Team layoffs and make sure Ann can't read it", "a page called Team plans and Ann cannot open it", "a page called Team pay with no access for Ann", "a page called Team pay and just for Ann", "a page about the so-called team readings", "a page called Team goals and hide it from the team", "a page called Plan for the team", ...["for me only", "only to me", "don't show it to the team", "keep it from the team", "keep it between us", "invisible to the team", "unshared", "unlisted", "restricted to me", "not for the team", "only Ann and I may read it", "nur fuer mich"].map((end) => `Create a page about LLMs and one inside it, ${end}`)]) expect(nothingPrivate(text), text).toBe(false);
  });
});

describe("pages the person named that were left out (decision 0176; seen of gpt-oss:20b)", () => {
  const PETS = "Create a page titled Pets. Inside it, add three child pages: Cats, Dogs, and Birds. Write two paragraphs on each page.";
  const titles = (res: LightMyRequestResponse) => cards(res).map((c) => c.preview.title);
  const silent = () => [{ stop: "end" as const, usage: USAGE }];
  const nudges = () => asked.at(-1)!.turns.filter((t) => t.role === "user" && (t as { text: string }).text.includes("the person named these pages")).map((t) => (t as { text: string }).text);
  /** What the tab was sent after its last card, without the steps. */
  const after = (res: LightMyRequestResponse) => { const all = lines(res); return all.slice(all.findLastIndex((e) => e.type === "proposal") + 1).filter((e) => e.type !== "step"); };
  /** Nothing more is asked of the model: the last of its answers is still there. */
  const notTold = async (text: string, over: Record<string, unknown> = {}, headers: Record<string, string> = FAMILY) => {
    const res = await ask(member, text, over, headers);
    expect(script).toHaveLength(1);
    script = [];
    return res;
  };
  beforeEach(ownAi);

  it("positive: the model is told once which, and goes on; what it said first stays", async () => {
    script = [use(newPage("Pets")), use(newPage("Cats", { parentId: "pr_1" })), say("I made two."), use(newPage("Dogs", { parentId: "pr_1" }), newPage("Birds", { parentId: "pr_1" })), say("And the others.")];
    const res = await ask(member, PETS, {}, FAMILY);
    expect(titles(res)).toEqual(["Pets", "Cats", "Dogs", "Birds"]);
    expect(lines(res).filter((e) => e.type === "text" || e.type === "restart").map((e) => e["text"])).toEqual(["I made two.", "And the others."]);
    // The tab keeps the first: a step between them starts a round of its own.
    expect(lines(res).slice(lines(res).findIndex((e) => e["text"] === "I made two.") + 1)[0]).toEqual({ type: "step", tool: "create_page" });
    expect(nudges()).toEqual([expect.stringContaining('no card for them yet: "Dogs", "Birds".')]);
  });

  it("positive: also where it ended without a word, or had only made the page they go in", async () => {
    script = [use(newPage("Cats"), newPage("Dogs")), silent, use(newPage("Birds")), say("Three.")];
    expect(titles(await ask(member, PETS, {}, FAMILY))).toEqual(["Cats", "Dogs", "Birds"]);
    // Only a tool's input is no words either: it goes.
    script = [use(newPage("Cats"), newPage("Dogs")), say('{"query":"Birds"}'), use(newPage("Birds")), say("Three.")];
    expect(lines(await ask(member, PETS, {}, FAMILY)).filter((e) => e.type === "text" || e.type === "restart").map((e) => e["text"] ?? e.type)).toEqual(['{"query":"Birds"}', "restart", "Three."]);
    script = [use(newPage("Pets")), say("Done."), use(...["Cats", "Dogs", "Birds"].map((t) => newPage(t))), say("Four.")];
    expect(titles(await ask(member, PETS, {}, FAMILY))).toEqual(["Pets", "Cats", "Dogs", "Birds"]);
  });

  it("positive: a title's unbroken spaces are plain ones, and so are those of the page it goes in", async () => {
    script = [use(newPage("Popular\u00a0models\u202f2")), use(newPage("Small", { parentId: "Popular\u00a0models 2" })), say("Two.")];
    expect(cards(await ask(member, "Add a page", {}, FAMILY)).map((c) => [c.preview.title, c.preview.parent?.title])).toEqual([["Popular models 2", undefined], ["Small", "Popular models 2"]]);
  });

  it("negative: isn't told where all are there, none is named, none was proposed, or the tab can't put a page inside another", async () => {
    script = [use(...["Pets", "Cats", "Dogs", "Birds"].map((t) => newPage(t))), say("Four."), say("Never asked.")];
    await notTold(PETS);
    script = [use(newPage("Cats")), say("One."), say("Never asked.")];
    await notTold("Create three pages about pets");
    script = [say("Those are there already."), say("Never asked.")];
    await notTold("Can you create pages: Cats, Dogs?");
    script = [use(newPage("Cats")), say("One."), say("Never asked.")];
    await notTold(PETS, {}, SHOWS);
    // Two others, and none of those it seemed to name: the names were misread.
    script = [use(newPage("Lions"), newPage("Tigers")), say("Two."), say("Never asked.")];
    await notTold(PETS);
  });

  it("negative: nor where anything may be Private: allowed, asked for, or known from earlier in the chat", async () => {
    script = [use(newPage("Pets")), say("One."), say("Never asked.")];
    await notTold("Create private pages: Cats, Dogs");
    script = [use(newPage("Pets")), say("One."), say("Never asked.")];
    await notTold("", { messages: [{ role: "user", text: "Hello" }, { role: "assistant", text: "Hello" }, { role: "user", text: PETS }] });
    // Asked about its first Private, it means it.
    const own = () => use(newPage("Cats", { private: true }));
    script = [use(newPage("Pets")), own(), own(), say("One."), say("Never asked.")];
    expect(titles(await notTold(PETS))).toEqual(["Pets"]);
    await pool.query("DELETE FROM app.ai_setting WHERE workspace_id = $1", [WS]);
    script = [use(newPage("Pets")), say("One."), say("Never asked.")];
    await notTold(PETS);
  });

  it("positive: also where it wrote the pages out in words and proposed none; its words stay if that fails", async () => {
    const written = 'I propose: create_page({"title":"Pets"}), then Cats,\u00a0 Dogs and Birds.';
    script = [say(written), use(...["Pets", "Cats", "Dogs", "Birds"].map((t) => newPage(t))), say("Four.")];
    const res = await ask(member, PETS, {}, FAMILY);
    expect(titles(res)).toEqual(["Pets", "Cats", "Dogs", "Birds"]);
    expect(nudges()).toEqual([expect.stringContaining('"Cats", "Dogs", "Birds"')]);
    script = [say(written), () => [{ error: new AiError("busy", "busy", 7) }]];
    expect(lines(await ask(member, PETS, {}, FAMILY)).filter((e) => e.type !== "step").map((e) => e["text"] ?? e.type)).toEqual([written, "error"]);
    // Nor where its words speak of Private.
    for (const words of ['create_page({"title":"Cats","private":true}), then Dogs and Birds', "create_page for Cats, Dogs and Birds as Private pages isn't possible here."]) {
      script = [say(words), say("Never asked.")];
      await notTold(PETS);
    }
    script = [say('create_page({"title":"Cats","private": false}), then Dogs and Birds'), use(...["Cats", "Dogs", "Birds"].map((t) => newPage(t))), say("Three.")];
    expect(titles(await ask(member, PETS, {}, FAMILY))).toHaveLength(3);
    // Words about other things, or most of the names left out, aren't the pages written out.
    for (const words of ["I didn't propose Cats, Dogs and Birds.", "Cats, Dogs and Birds are there already."]) {
      script = [say(words), say("Never asked.")];
      await notTold(PETS);
    }
  });

  it("edge cases: one that names a tool and too few of the pages is only told that it made nothing (decision 0182)", async () => {
    script = [say("Use create_page for Cats first."), use(newPage("Cats")), say("One.")];
    expect(titles(await ask(member, PETS, {}, FAMILY)).slice(0, 1)).toEqual(["Cats"]);
    expect(asked.flatMap((r) => r.turns)).toContainEqual(PROMISED_TURN);
  });

  it("positive: also for a page that has the team in its name", async () => {
    script = [use(newPage("Team handbook")), say("One."), use(newPage("Holidays"), newPage("Expenses")), say("Three.")];
    expect(titles(await ask(member, "Make a page called Team handbook with two pages inside it: Holidays and Expenses.", {}, FAMILY))).toEqual(["Team handbook", "Holidays", "Expenses"]);
  });

  it("positive: also after a call that couldn't be read and says nothing of Private", async () => {
    for (const raw of [undefined, "", "unexpected end of input", '{"title":"Dogs","markdown":"a "b""}', '"title":"Dogs","private":false']) {
      script = [use(newPage("Pets")), () => [{ stop: "garbled", usage: USAGE, ...(raw === undefined ? {} : { raw }) }], use(newPage("Cats")), say("Two."), use(newPage("Dogs"), newPage("Birds")), say("Four.")];
      expect(titles(await ask(member, PETS, {}, FAMILY)), String(raw)).toEqual(["Pets", "Cats", "Dogs", "Birds"]);
    }
  });

  it("negative: but not after one that says Private, or where the person or the AI may mean it", async () => {
    const broken = (raw: string) => () => [{ stop: "garbled" as const, usage: USAGE, raw }];
    const mine = await page(member, "x", { private: true });
    // With its brace or without, whole or cut off before it said: made again without Private, it isn't offered.
    for (const raw of ['{"title":"Cats","private":true,"x', '"title":"Cats","private":true,"markdown":"x"', `"title":"Cats","parentId":"${mine}"`, '{"title":"Cats","private":']) {
      script = [use(newPage("Pets")), broken(raw), use(newPage("Cats")), say("One."), say("Never asked.")];
      expect(titles(await notTold(PETS)), raw).toEqual(["Pets"]);
    }
    script = [broken('"title":"People","csv":"Name,City","private":true}'), use(table()), say("None."), say("Never asked.")];
    expect(cards(await notTold(PETS))).toEqual([]);
    // Asked for in Private, or by an AI that may see Private pages: made again without saying so, it isn't offered.
    script = [broken(""), use(newPage("Cats")), say("None."), say("Never asked.")];
    expect(titles(await notTold("Create the private pages: Cats, Dogs"))).toEqual([]);
    await pool.query("DELETE FROM app.ai_setting WHERE workspace_id = $1", [WS]);
    script = [broken(""), use(newPage("Cats")), say("None."), say("Never asked.")];
    expect(titles(await notTold(PETS))).toEqual([]);
  });

  it("negative: a new wording of a page there is a card for is asked about twice, and is then a card", async () => {
    const worded = (n: number) => use(newPage("Pets", { markdown: `Wording ${n}\n\nof it` }));
    const made = async (text = "Create another page about pets") => cards(await ask(member, text, {}, FAMILY)).map((c) => /Wording \d/.exec((c.preview as unknown as { markdown: string }).markdown)?.[0]);
    script = [use(newPage("Pets")), worded(1), worded(2), say("One.")];
    expect(await made()).toEqual([undefined]);
    script = [use(newPage("Pets")), worded(1), worded(2), worded(3), worded(4), worded(4), say("Three.")];
    expect(await made()).toEqual([undefined, "Wording 3", "Wording 4"]);
    expect(resultsSent().filter((r) => r.content.startsWith(PROPOSED_OTHERWISE))).toHaveLength(3);
    // Where the person surely wants one, no wording is a second card, unless it is far longer (decision 0185).
    script = [use(newPage("Pets", { markdown: "A few words\n\nof it" })), worded(1), worded(2), worded(3), worded(4), say("One.")];
    expect(await made("Create a page about pets")).toEqual([undefined]);
    const long = () => use(newPage("Pets", { markdown: `Wording 5\n\n${"All about pets. ".repeat(20)}` }));
    script = [use(newPage("Pets", { markdown: "A few words\n\nof it" })), long(), long(), say("Two.")];
    expect(await made("Create a page about pets")).toEqual([undefined, "Wording 5"]);
  });

  it("negative: a call broken off within its no to Private isn't one for Private (decision 0185)", async () => {
    const broken = (raw: string) => () => [{ stop: "garbled" as const, usage: USAGE, raw }];
    for (const raw of ['{"title":"Cats","private":f', '{"title":"Cats","private":fals', '{"title":"Cats","private":??,"x', '{"title":"Cats","private":"f\\u']) {
      script = [use(newPage("Pets")), broken(raw), use(newPage("Cats"), newPage("Dogs"), newPage("Birds")), say("Four.")];
      expect(titles(await ask(member, PETS, {}, FAMILY)), raw).toEqual(["Pets", "Cats", "Dogs", "Birds"]);
    }
    // "For me only" begins as a no does; and what can't be read is a no only where nothing may be Private.
    for (const [raw, text] of [['{"title":"Cats","private":"for me only"', PETS], ['{"title":"Cats","private":??,"x', "Create the pages: Cats, Dogs. Only for me"]] as const) {
      script = [broken(raw), use(newPage("Cats")), say("None."), say("Never asked.")];
      expect(titles(await notTold(text)), raw).toEqual([]);
    }
  });

  it("negative: a change it proposed already isn't a second card when it goes on", async () => {
    const pageId = await page(member);
    const more = () => use(call("append_to_page", { pageId, markdown: "More" }));
    script = [use(newPage("Pets")), more(), say("Done."), more(), say("Done.")];
    const res = await ask(member, PETS, {}, FAMILY);
    expect(cards(res)).toHaveLength(2);
    expect(resultsSent().at(-1)!.content).toContain("already");
  });

  it("edge cases: it is told once only, what stands stays if it can't go on, and a cut-off answer is left", async () => {
    script = [use(newPage("Pets")), say("Done."), say("Still done."), say("Never asked.")];
    expect(after(await notTold(PETS)).map((e) => e["text"] ?? e.type)).toEqual(["Done.", "Still done.", "done"]);
    script = [use(newPage("Pets")), say("Done."), () => [{ error: new AiError("busy", "busy", 7) }]];
    expect(after(await ask(member, PETS, {}, FAMILY)).map((e) => e["text"] ?? e.type)).toEqual(["Done.", "done"]);
    // Nor when it had begun to go on.
    script = [use(newPage("Pets")), say("Done."), use(newPage("Cats")), () => [{ text: "Let me" }, { error: new AiError("busy", "busy", 7) }]];
    const begun = await ask(member, PETS, {}, FAMILY);
    expect(titles(begun)).toEqual(["Pets", "Cats"]);
    expect(lines(begun).at(-1)).toEqual({ type: "done", stop: "end" });
    script = [use(newPage("Pets")), silent, silent, silent];
    expect(lines(await ask(member, PETS, {}, FAMILY)).at(-1)).toEqual({ type: "done", stop: "end" });
    script = [use(newPage("Pets")), () => [{ text: "I" }, { stop: "limit", usage: USAGE }], say("Never asked.")];
    expect(lines(await notTold(PETS)).at(-1)).toEqual({ type: "done", stop: "limit" });
  });

  it("edge cases: with too few calls left for the pages, it isn't told", async () => {
    const reads = (n: number) => use(...Array.from({ length: n }, () => call("list_pages", {})));
    // 20 calls in all: three pages fit after 16, not after 17.
    script = [use(newPage("Pets")), reads(16), say("Done."), say("Never asked.")];
    await notTold(PETS);
    script = [use(newPage("Pets")), reads(15), say("Done."), use(...["Cats", "Dogs", "Birds"].map((t) => newPage(t))), say("Four.")];
    expect(titles(await ask(member, PETS, {}, FAMILY))).toHaveLength(4);
  });

  it("edge cases: one title in two places or for Private isn't a page made twice", async () => {
    const other = { markdown: "Quite\n\nother" };
    script = [use(newPage("Cats"), newPage("Dogs")), use(newPage("Notes", { parentId: "pr_1" })), use(newPage("Notes", { parentId: "pr_2", ...other })), say("Four.")];
    expect(titles(await ask(member, "Add pages", {}, FAMILY))).toEqual(["Cats", "Dogs", "Notes", "Notes"]);
    // Asked about one, the next of another title is asked about too.
    script = [use(newPage("Cats"), newPage("Dogs")), use(newPage("Cats", other)), use(newPage("Dogs", other)), say("Two.")];
    expect(titles(await ask(member, "Add pages", {}, FAMILY))).toEqual(["Cats", "Dogs"]);
  });
});

describe("a database inside a page of the same answer (decision 0182)", () => {
  const seen = (res: LightMyRequestResponse) => cards(res).map((c) => [c.tool, c.preview.title, c.preview.parent?.title ?? null, c.preview.private]);
  const makes = (input: Record<string, unknown>) => member.call("POST", "/api/ai/apply", { chatId: chatId(), tool: "create_database", input, idempotencyKey: key() });

  it("positive: goes inside by the page's short id or its title, and is made there once the page is", async () => {
    for (const parentId of ["pr_1", "Kitchen"]) {
      script = [use(newPage("Kitchen")), use(table({ parentId })), say("Two.")];
      const res = await ask(member, "a page Kitchen with a database of people", {}, FAMILY);
      expect(seen(res)).toEqual([["create_page", "Kitchen", null, false], ["create_database", "People", "Kitchen", false]]);
      const [outer, inner] = cards(res);
      expect(inner!.input).toMatchObject({ parentId: null, under: outer!.id });
      expect(resultsSent().at(-1)!.error).toBe(false);
      const top = (await applies(member, outer!.input)).json() as { pageId: string };
      const { under: _under, ...input } = inner!.input;
      const made = await makes({ ...input, parentId: top.pageId });
      expect(made.statusCode).toBe(200);
      expect((await pool.query("SELECT parent_id, scope, kind FROM app.page WHERE id = $1", [(made.json() as { pageId: string }).pageId])).rows).toEqual([{ parent_id: top.pageId, scope: "workspace", kind: "database" }]);
    }
  });

  it("positive: is Private inside a Private page, though the model doesn't say so", async () => {
    script = [use(newPage("Mine", { private: true })), use(table({ parentId: "pr_1" })), say("Two.")];
    const res = await ask(member, "a private page with a table in it", {}, FAMILY);
    expect(seen(res)).toEqual([["create_page", "Mine", null, true], ["create_database", "People", "Mine", true]]);
    expect(cards(res)[1]!.input).toMatchObject({ private: true });
  });

  it("negative: a Private one isn't put inside a page others see, nor offered to them next", async () => {
    script = [use(newPage("Ours")), use(table({ parentId: "pr_1", private: true })), use(table({ parentId: "pr_1" })), say("One.")];
    expect(seen(await ask(member, "a page, and a private table", {}, FAMILY))).toEqual([["create_page", "Ours", null, false]]);
  });

  it("negative: a page that isn't there is explained, with those that are; not to a tab that can't show it", async () => {
    script = [use(newPage("Kitchen")), use(table({ parentId: "pr_9" })), say("One.")];
    expect(cards(await ask(member, "a page and a table", {}, FAMILY))).toHaveLength(1);
    expect(resultsSent().at(-1)).toMatchObject({ error: true, content: expect.stringContaining(PROPOSE_FIRST) });
    expect(resultsSent().at(-1)!.content).toContain('"Kitchen" (pr_1)');
    script = [use(newPage("Kitchen")), use(table({ parentId: "pr_1" })), say("One.")];
    expect(cards(await ask(member, "a page and a table"))).toHaveLength(1);
    expect(resultsSent().at(-1)!.content).not.toContain(PROPOSE_FIRST);
  });

  it("edge cases: nothing goes inside a database's card, and one sent back for its rows keeps its place", async () => {
    script = [use(table()), inside(0, "Child"), say("One.")];
    expect(seen(await ask(member, "a table and a page", {}, FAMILY))).toEqual([["create_database", "People", null, false]]);
    const rows = (n: number) => `Name,City\n${Array.from({ length: n }, (_, i) => `P${i},Oslo`).join("\n")}`;
    script = [use(newPage("Kitchen")), use(table({ parentId: "pr_1", csv: rows(19) })), use(table({ parentId: "pr_1", csv: rows(18) })), say("Two.")];
    const [kitchen, people] = cards(await ask(member, "a page Kitchen with a database of 20 people", {}, FAMILY));
    expect(people).toMatchObject({ input: { parentId: null, under: kitchen!.id, csv: rows(19) }, preview: { parent: { title: "Kitchen" } } });
    // First at the top, then inside the page: the one with more rows, in the last place.
    script = [use(table({ csv: rows(19) })), use(newPage("Kitchen")), use(table({ parentId: "pr_1", csv: rows(18) })), say("Two.")];
    const [outer, moved] = cards(await ask(member, "a page Kitchen with a database of 20 people", {}, FAMILY));
    expect(moved).toMatchObject({ input: { parentId: null, under: outer!.id, csv: rows(19) }, preview: { parent: { title: "Kitchen" } } });
    script = [use(newPage("Twin", { markdown: "One thing\n\nand more" }), newPage("Twin", { markdown: "Another thing\n\nand more" })), use(table({ parentId: "Twin" })), say("Two.")];
    expect(seen(await ask(member, "twins with a table", {}, FAMILY)).map((c) => c[1])).toEqual(["Twin", "Twin"]);
  });

  it("negative: a table that waits for its missing rows isn't offered to others once anything is meant for Private", async () => {
    const rows = (first: string, n: number) => `${first},City\n${Array.from({ length: n }, (_, i) => `P${i},Oslo`).join("\n")}`;
    const short = () => use(table({ csv: rows("Name", 19) }));
    const others = async (who: Person, ...rounds: Array<ReturnType<typeof use>>) => {
      script = [short(), ...rounds, say("Done.")];
      return cards(await ask(who, "a database of 20 people", {}, FAMILY)).filter((c) => !c.preview.private);
    };
    expect(await others(member)).toHaveLength(1);
    expect(await others(member, use(table({ title: "Salaries", csv: rows("Who", 20), private: true })))).toEqual([]);
    expect(await others(member, use(newPage("Mine", { private: true })), use(table({ parentId: "pr_1", title: "Salaries", csv: rows("Who", 20) })))).toEqual([]);
    expect(await others(member, use(newPage("Mine", { private: true, markdown: "P0 lives in Oslo\n\nP1 too" })))).toEqual([]);
    // Too broken to read, twice; one that says it isn't Private leaves the first.
    const broken = (isPrivate: boolean) => (): readonly Step[] => [{ stop: "garbled", usage: USAGE, raw: `create_database {"title":"Salaries","private":${isPrivate},"csv":"Who,City\\nP0,Oslo\\nP1,"Rome"` }];
    expect(await others(member, broken(true), broken(true))).toEqual([]);
    expect(await others(member, broken(false), broken(false))).toHaveLength(1);
    // Refused there too, where the person hasn't allowed AI on their Private pages.
    await ownAi();
    expect(await others(member, use(table({ title: "Salaries", csv: rows("Who", 20), private: true })))).toEqual([]);
    expect(said()).toContain(PRIVATE_OFF_TABLE);
  });

  it("edge cases: knows a table's rows in whatever a call would write", () => {
    const csv = 'Name,City\r\n"Ada, Countess",Oslo\n Bo ,Rome\n\nX,1';
    for (const input of [{ csv: "Who\nBO" }, { markdown: "Pay of ada is 5" }, { title: "bo" }]) expect(sharesRows(csv, input), JSON.stringify(input)).toBe(true);
    // The heading, another column, a name of one letter, and nothing at all say nothing.
    for (const input of [{ csv: "Name,City\nCy,Oslo" }, { markdown: "x" }, {}, null, undefined]) expect(sharesRows(csv, input), JSON.stringify(input)).toBe(false);
    for (const none of ["", "Name", undefined]) expect(sharesRows(none, { csv: "Name\nBo" })).toBe(false);
  });
});

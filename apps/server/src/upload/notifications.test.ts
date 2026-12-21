import type { Role } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { NOTIFICATION_DAYS, pruneNotifications, setEmail } from "./notifications.ts";
import { parseUpload } from "./parse.ts";

/**
 * Who hears of a comment, and people marking their own notifications read (docs/design/m5-comments.md, "Notifications";
 * M5 PR 2), through the upload endpoint. Each test makes its own workspace.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const NOW = Date.UTC(2026, 11, 12, 12);

async function person(ws: string, role: Role = "member", name = "Someone Real"): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', true)`, [user, name]);
  await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name", [user, name]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  return user;
}

type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> };
let opCount = 0;
async function upload(actor: string, ...ops: RawOp[]): Promise<Result[]> {
  const body = { installId: "i1", ops: ops.map((o) => ({ ...o, metadata: JSON.stringify({ opId: `op_${++opCount}`, createdAt: NOW - 1000 }) })) };
  return (await applyUpload(pool, actor, parseUpload(body), { now: NOW })).results;
}
async function applied(actor: string, ...ops: RawOp[]): Promise<void> {
  expect(await upload(actor, ...ops)).toEqual(ops.map((_, i) => ({ opId: `op_${opCount - ops.length + i + 1}`, status: "applied" })));
}

type Part = string | { user: string };
const body = (...parts: Part[]) =>
  JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: parts.map((p) => (typeof p === "string" ? { type: "text", text: p } : { type: "mention", attrs: { kind: "user", targetId: p.user } })) }] });
const newPage = (page: string, ws: string, extra: Record<string, unknown> = {}): RawOp => ({ op: "PUT", table: "page", id: page, data: { workspace_id: ws, parent_id: null, sort_key: "a", title: page, kind: "page", scope: "workspace", ...extra } });
const share = (user: string, page: string, level = "comment"): RawOp => ({ op: "PUT", table: "page_share", id: `${user}:${page}`, data: { level } });
const newThread = (thread: string, page: string): RawOp => ({ op: "PUT", table: "comment_thread", id: thread, data: { page_id: page, block_id: "b_1", quote: "q" } });
const says = (comment: string, thread: string, ...parts: Part[]): RawOp => ({ op: "PUT", table: "comment", id: comment, data: { thread_id: thread, body: body(...parts) } });
const edits = (comment: string, ...parts: Part[]): RawOp => ({ op: "PATCH", table: "comment", id: comment, data: { body: body(...parts) } });

/** Ann owns the workspace and made its page; Ben and Cy are members; Gus and Gia guests the page is shared with. */
async function setup() {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  const [ann, ben, cy, gus, gia] = [await person(ws, "owner", "Ann"), await person(ws, "member", "Ben"), await person(ws, "member", "Cy"), await person(ws, "guest", "Gus"), await person(ws, "guest", "Gia")];
  const page = id("p");
  await applied(ann, newPage(page, ws), share(gus, page), share(gia, page));
  return { ws, page, ann, ben, cy, gus, gia };
}
type Note = { id: string; user_id: string; kind: string; thread_id: string; comment_id: string; block_id: string; actor_id: string; excerpt: string; read: boolean };
const notes = async (page: string) => (await pool.query<Note>("SELECT id, user_id, kind, thread_id, comment_id, block_id, actor_id, excerpt, read_at IS NOT NULL AS read FROM app.notification WHERE page_id = $1 ORDER BY created_at, user_id", [page])).rows;
const kinds = async (page: string, comment?: string) => Object.fromEntries((await notes(page)).filter((x) => comment === undefined || x.comment_id === comment).map((x) => [x.user_id, x.kind]));

describe("positive", () => {
  it("tells the page's creator of a new thread, and the people it mentions", async () => {
    const { page, ws, ann, ben, cy } = await setup();
    const [t, c] = [id("t"), id("c")];
    await applied(ben, newThread(t, page), says(c, t, "Ask ", { user: cy }, " about it"));
    expect(await notes(page)).toEqual(
      [
        { user_id: ann, kind: "new_thread" },
        { user_id: cy, kind: "comment_mention" },
      ].map((x) => ({ ...x, id: expect.any(String) as string, thread_id: t, comment_id: c, block_id: "b_1", actor_id: ben, excerpt: "Ask @Cy about it", read: false })),
    );
    expect((await pool.query("SELECT DISTINCT workspace_id FROM app.notification WHERE page_id = $1", [page])).rows).toEqual([{ workspace_id: ws }]);
  });

  it("tells everyone in a thread of a reply: who started it, who replied, and who was mentioned; not the page's creator", async () => {
    const { page, ann, ben, cy, gus } = await setup();
    const [t, c1, c2, c3] = [id("t"), id("c"), id("c"), id("c")];
    await applied(ben, newThread(t, page), says(c1, t, "Hello ", { user: cy }));
    await applied(gus, says(c2, t, "Yes"));
    expect(await kinds(page, c2)).toEqual({ [ben]: "reply", [cy]: "reply" });
    await applied(cy, says(c3, t, "Agreed"));
    expect(await kinds(page, c3)).toEqual({ [ben]: "reply", [gus]: "reply" });
    expect((await notes(page)).filter((x) => x.user_id === ann).map((x) => x.kind)).toEqual(["new_thread"]);
  });

  it("marks a person's own notification read, keeping when, and unread again", async () => {
    const { page, ann, ben } = await setup();
    const t = id("t");
    await applied(ben, newThread(t, page), says(id("c"), t, "Hi"));
    const [note] = await notes(page);
    const mark = (read_at: string | null): RawOp => ({ op: "PATCH", table: "notification", id: note!.id, data: { read_at } });
    await applied(ann, mark("2001-01-01T00:00:00Z"));
    const at = async () => (await pool.query<{ read_at: Date | null }>("SELECT read_at FROM app.notification WHERE id = $1", [note!.id])).rows[0]!.read_at;
    const first = await at();
    expect(first!.getFullYear()).toBeGreaterThan(2001);
    await applied(ann, mark("2026-12-12T00:00:00Z"));
    expect(await at()).toEqual(first);
    await applied(ann, mark(null));
    expect(await at()).toBeNull();
  });

  it("tells only people an edit adds, and keeps everyone's excerpt as the comment now reads", async () => {
    const { page, ann, ben, cy } = await setup();
    const [t, c] = [id("t"), id("c")];
    await applied(ben, newThread(t, page), says(c, t, "The password is swordfish"));
    await applied(ben, edits(c, "See ", { user: cy }));
    expect((await notes(page)).map((x) => [x.user_id, x.kind, x.excerpt]).sort()).toEqual([[ann, "new_thread", "See @Cy"], [cy, "comment_mention", "See @Cy"]].sort());
  });

  it("turns a person's email for a workspace off and on, the row made by the first choice (M5 PR 3)", async () => {
    const { ws, ben, gus } = await setup();
    const choose = (who: string, email: unknown, op: "PUT" | "PATCH" = "PUT"): RawOp => ({ op, table: "notification_setting", id: `${who}:${ws}`, data: op === "PUT" ? { workspace_id: ws, email } : { email } });
    const chosen = async () => Object.fromEntries((await pool.query<{ user_id: string; email: boolean }>("SELECT user_id, email FROM app.notification_setting WHERE workspace_id = $1", [ws])).rows.map((r) => [r.user_id, r.email]));
    await applied(ben, choose(ben, 0));
    await applied(gus, choose(gus, 1));
    expect(await chosen()).toEqual({ [ben]: false, [gus]: true });
    await applied(ben, choose(ben, 1, "PATCH"));
    // Another device made the row too, offline; and one whose row the server never got.
    await applied(gus, choose(gus, 0));
    expect(await chosen()).toEqual({ [ben]: true, [gus]: false });
    await applied(ben, { op: "PATCH", table: "notification_setting", id: `${ben}:${ws}`, data: {} });
    expect(await chosen()).toEqual({ [ben]: true, [gus]: false });
  });

  it("turns Slack messages off and on beside email, writing only what was chosen (M5 PR 5)", async () => {
    const { ws, ben } = await setup();
    const choose = (data: object, op: "PUT" | "PATCH"): RawOp => ({ op, table: "notification_setting", id: `${ben}:${ws}`, data: { ...data } });
    const chosen = async () => (await pool.query("SELECT email, slack FROM app.notification_setting WHERE user_id = $1", [ben])).rows;
    await applied(ben, choose({ workspace_id: ws, slack: 0 }, "PUT"));
    expect(await chosen()).toEqual([{ email: true, slack: false }]);
    // Unsubscribed from an email since; a device that hasn't heard makes the row again for Slack alone.
    await setEmail(pool, ben, ws, false);
    await applied(ben, choose({ workspace_id: ws, email: null, slack: 1 }, "PUT"));
    expect(await chosen()).toEqual([{ email: false, slack: true }]);
    await applied(ben, choose({ email: 1, slack: 0 }, "PATCH"));
    expect(await chosen()).toEqual([{ email: true, slack: false }]);
    // Each starts again from when it was turned on, and only that one.
    const from = async (table: string) => (await pool.query(`SELECT sent_until > now() - interval '1 minute' AS now FROM app.${table} WHERE user_id = $1`, [ben])).rows;
    expect([await from("notification_email"), await from("notification_slack")]).toEqual([[{ now: true }], [{ now: true }]]);
  });

  it("deletes old notifications, in batches", async () => {
    const { page, ben } = await setup();
    for (const days of [1, NOTIFICATION_DAYS - 1, NOTIFICATION_DAYS + 1, NOTIFICATION_DAYS + 2, 400])
      await pool.query("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, excerpt, created_at) SELECT $1, workspace_id, id, 'mention', $3, now() - make_interval(days => $4) FROM app.page WHERE id = $2", [ben, page, `${days}`, days]);
    expect(await pruneNotifications(pool, { batch: 2 })).toBe(3);
    expect((await notes(page)).map((x) => x.excerpt).sort()).toEqual(["1", `${NOTIFICATION_DAYS - 1}`]);
    expect(await pruneNotifications(pool)).toBe(0);
  });
});

describe("negative", () => {
  it("tells nobody who can't read the page: a guest it isn't shared with, a removed member, someone elsewhere", async () => {
    const { ws, page, ann, ben } = await setup();
    const unshared = await person(ws, "guest");
    const gone = await person(ws);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [gone]);
    const elsewhere = (await setup()).ann;
    const t = id("t");
    await applied(ann, newThread(t, page), says(id("c"), t, { user: unshared }, { user: gone }, { user: elsewhere }, { user: "nobody" }));
    expect(await notes(page)).toEqual([]);
    await applied(ben, says(id("c"), t, "reply"));
    expect((await notes(page)).map((x) => x.user_id)).toEqual([ann]);
  });

  it("tells nobody about comments on their own Private page", async () => {
    const { ws, ben, cy } = await setup();
    const [mine, t] = [id("p"), id("t")];
    await applied(ben, newPage(mine, ws, { scope: "private" }), newThread(t, mine), says(id("c"), t, { user: cy }, { user: ben }));
    expect(await notes(mine)).toEqual([]);
  });

  it("doesn't tell a guest of comments on a shared database's rows, whose threads they don't have", async () => {
    const { ws, ann, ben, gus } = await setup();
    const [base, row, t] = [id("db"), id("row"), id("t")];
    await applied(ann, newPage(base, ws, { kind: "database" }), newPage(row, ws, { kind: "row", parent_id: base }), share(gus, base), newThread(t, row), says(id("c"), t, { user: gus }, { user: ben }));
    expect((await notes(row)).map((x) => x.user_id)).toEqual([ben]);
  });

  it("changes nothing of someone else's, and says nothing of it", async () => {
    const { page, ben, cy } = await setup();
    const t = id("t");
    await applied(ben, newThread(t, page), says(id("c"), t, "Hi"));
    const [note] = await notes(page);
    const mark = (which: string): RawOp => ({ op: "PATCH", table: "notification", id: which, data: { read_at: "2026-12-12T00:00:00Z" } });
    const answers = await upload(cy, mark(note!.id), mark("never-was"));
    expect(answers.map((r) => [r.status, r.reason])).toEqual([["applied", undefined], ["applied", undefined]]);
    expect((await notes(page))[0]!.read).toBe(false);
  });

  it("refuses to make, delete or change a notification, and carries on with the rest", async () => {
    const { page, ann, ben } = await setup();
    const t = id("t");
    await applied(ben, newThread(t, page), says(id("c"), t, "Hi"));
    const [note] = await notes(page);
    const results = await upload(
      ann,
      { op: "PUT", table: "notification", id: "made-up", data: { read_at: null } },
      { op: "DELETE", table: "notification", id: note!.id },
      { op: "PATCH", table: "notification", id: "other", data: { excerpt: "forged", read_at: null } },
      says(id("c"), t, "Still here"),
    );
    expect(results.map((r) => r.status)).toEqual(["rejected:invalid", "rejected:invalid", "rejected:invalid", "applied"]);
    expect((await notes(page))[0]).toMatchObject({ id: note!.id, excerpt: "Hi", read: false });
  });

  it("refuses a setting that is someone else's, for a workspace they aren't in, malformed or deleted (M5 PR 3)", async () => {
    const { ws, ben, cy } = await setup();
    const other = (await setup()).ws;
    const gone = await person(ws);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [gone]);
    const put = (rowId: string, data: Record<string, unknown>): RawOp => ({ op: "PUT", table: "notification_setting", id: rowId, data });
    const answers = await upload(
      ben,
      put(`${cy}:${ws}`, { email: 0 }),
      put(`${ben}:${other}`, { email: 0 }),
      put(`${ben}:nowhere`, { email: 0 }),
      put(`${ben}:${ws}`, { email: 2 }),
    );
    expect(answers.map((r) => r.status)).toEqual(["rejected:forbidden", "rejected:forbidden", "rejected:forbidden", "rejected:invalid"]);
    const alone = async (op: RawOp) => (await upload(ben, op))[0]!.status;
    const mine = `${ben}:${ws}`;
    for (const data of [{ email: "0" }, { email: true }, { email: 0, slack: 2 }, { slack: false }, { slack: null }, {}, { email: 0, updated_at: "x" }, { email: 0, workspace_id: other }, { email: 0, user_id: cy }]) expect(await alone(put(mine, data)), JSON.stringify(data)).toBe("rejected:invalid");
    expect(await alone({ op: "DELETE", table: "notification_setting", id: mine })).toBe("rejected:invalid");
    expect((await upload(gone, put(`${gone}:${ws}`, { email: 0 })))[0]!.status).toBe("rejected:forbidden");
    expect((await pool.query("SELECT 1 FROM app.notification_setting WHERE workspace_id = ANY($1)", [[ws, other]])).rowCount).toBe(0);
  });

  it("tells nobody of a comment that is refused", async () => {
    const { page, ann, ben } = await setup();
    const [t, c] = [id("t"), id("c")];
    await applied(ann, newThread(t, page), says(c, t, "Hi"));
    expect((await upload(ben, edits(c, "Hi ", { user: ben }), says(c, t, { user: ben }))).map((r) => r.status)).toEqual(["rejected:forbidden", "skipped:dependency"]);
    expect(await notes(page)).toEqual([]);
  });
});

describe("edge cases", () => {
  it("tells nobody of comments written quietly, as an import of an export writes them, new or edited (decision 0119)", async () => {
    const { page, ben, cy } = await setup();
    const [t, c] = [id("t"), id("c")];
    const quietly = async (...ops: RawOp[]) => {
      const sent = { installId: "i1", ops: ops.map((o) => ({ ...o, metadata: JSON.stringify({ opId: `op_${++opCount}`, createdAt: NOW - 1000 }) })) };
      return (await applyUpload(pool, ben, parseUpload(sent), { now: NOW, quiet: true })).results.map((r) => r.status);
    };
    expect(await quietly(newThread(t, page), says(c, t, "Ask ", { user: cy }))).toEqual(["applied", "applied"]);
    expect(await notes(page)).toEqual([]);
    // An edit that names someone new is quiet too: the reply named nobody, the edit names Ben's colleague Cy.
    const [t2, c2] = [id("t"), id("c")];
    expect(await quietly(newThread(t2, page), says(c2, t2, "Ask"))).toEqual(["applied", "applied"]);
    expect(await quietly(edits(c2, "Now ", { user: cy }))).toEqual(["applied"]);
    expect(await notes(page)).toEqual([]);
    // The same reply written as a member writes it is heard.
    await applied(ben, says(id("c"), t, "Hey ", { user: cy }));
    expect(Object.values(await kinds(page))).toEqual(["comment_mention"]);
  });

  it("gives one person one notification per comment, as the strongest kind", async () => {
    const { page, ann, ben } = await setup();
    const t = id("t");
    await applied(ben, newThread(t, page), says(id("c"), t, { user: ann }, " and ", { user: ann }, { user: ben }));
    expect((await notes(page)).map((x) => [x.user_id, x.kind])).toEqual([[ann, "comment_mention"]]);
  });

  it("makes a mention of a reply someone had read, unread again, when an edit names them", async () => {
    const { page, ann, ben } = await setup();
    const [t, c] = [id("t"), id("c")];
    await applied(ann, newThread(t, page), says(id("c"), t, "Hi"));
    await applied(ben, says(c, t, "Yes"));
    const [note] = await notes(page);
    await applied(ann, { op: "PATCH", table: "notification", id: note!.id, data: { read_at: "2026-12-12T00:00:00Z" } });
    await applied(ben, edits(c, "Yes, ", { user: ann }));
    expect(await notes(page)).toEqual([{ ...note, kind: "comment_mention", excerpt: "Yes, @Ann", read: false }]);
    // Email waits from when they were told of this, not of the reply (M5 PR 3).
    expect((await pool.query<{ again: boolean }>("SELECT told_at > created_at AS again FROM app.notification WHERE id = $1", [note!.id])).rows).toEqual([{ again: true }]);
    // Editing again without naming anyone new leaves what they've read alone.
    await applied(ann, { op: "PATCH", table: "notification", id: note!.id, data: { read_at: "2026-12-12T00:00:00Z" } });
    await applied(ben, edits(c, "Yes!! ", { user: ann }));
    expect(await notes(page)).toEqual([{ ...note, kind: "comment_mention", excerpt: "Yes!! @Ann", read: true }]);
  });

  it("doesn't name other guests to a guest", async () => {
    const { page, ann, ben, gus, gia } = await setup();
    const t = id("t");
    await applied(ann, newThread(t, page), says(id("c"), t, { user: gus }, " ", { user: gia }, " ", { user: ben }));
    const by = Object.fromEntries((await notes(page)).map((x) => [x.user_id, x.excerpt]));
    expect(by).toEqual({ [gus]: "@Gus @someone @Ben", [gia]: "@someone @Gia @Ben", [ben]: "@Gus @Gia @Ben" });
  });

  it("takes a guest's away with the share, a comment's with it, and everyone's as a page goes Private", async () => {
    const { page, ben, gus, ann } = await setup();
    const [t, c] = [id("t"), id("c")];
    await applied(ann, newThread(t, page), says(c, t, { user: gus }, { user: ben }));
    await applied(ann, { op: "DELETE", table: "page_share", id: `${gus}:${page}` });
    expect((await notes(page)).map((x) => x.user_id)).toEqual([ben]);
    await applied(ann, { op: "DELETE", table: "comment", id: c });
    expect(await notes(page)).toEqual([]);

    const second = await setup();
    const t2 = id("t");
    await applied(second.ann, newThread(t2, second.page), says(id("c"), t2, { user: second.ben }));
    expect(await notes(second.page)).toHaveLength(1);
    await applied(second.ann, { op: "DELETE", table: "page_share", id: `${second.gus}:${second.page}` }, { op: "DELETE", table: "page_share", id: `${second.gia}:${second.page}` }, { op: "PATCH", table: "page", id: second.page, data: { scope: "private" } });
    expect(await notes(second.page)).toEqual([]);
  });

  it("applies a retried upload once", async () => {
    const { page, ben } = await setup();
    const t = id("t");
    const raw = { installId: "i1", ops: [newThread(t, page), says(id("c"), t, "Hi")].map((o) => ({ ...o, metadata: JSON.stringify({ opId: `op_${++opCount}`, createdAt: NOW - 1000 }) })) };
    for (let i = 0; i < 2; i++) await applyUpload(pool, ben, parseUpload(raw), { now: NOW });
    expect(await notes(page)).toHaveLength(1);
  });
});

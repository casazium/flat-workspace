import { describe, expect, it } from "vitest";
import { ELSEWHERE_DEFAULT, MARK_BATCH, notificationWrites } from "./notifications.ts";
import { sqliteRows, type FakeRows } from "./testing.ts";

function setup() {
  const rows = sqliteRows();
  const page = (id: string, over = {}) => rows.put("page", { id, workspace_id: "w_1", scope: "workspace", kind: "page", title: `T ${id}`, trashed_at: null, ...over });
  page("p_1");
  return { rows, page };
}
let n = 0;
const note = (rows: FakeRows, over: Record<string, string | null> = {}) => {
  const id = over["id"] ?? `n_${++n}`;
  rows.put("notification", { workspace_id: "w_1", page_id: "p_1", kind: "reply", thread_id: "t_1", block_id: "b_1", actor_id: "u_b", excerpt: "Hi", created_at: "2026-12-12T10:00:00Z", read_at: null, ...over, id });
  return id;
};
const ids = async (rows: FakeRows) => (await rows.notifications("w_1")).map((x) => x.id);

describe("positive", () => {
  it("reads a workspace's notifications, newest first, with their page's title", async () => {
    const { rows } = setup();
    note(rows, { id: "old", created_at: "2026-12-12T09:00:00Z", read_at: "2026-12-12T09:30:00Z" });
    note(rows, { id: "new" });
    note(rows, { id: "elsewhere", workspace_id: "w_2" });
    const list = await rows.notifications("w_1");
    expect(list[0]).toEqual({ id: "new", kind: "reply", pageId: "p_1", title: "T p_1", threadId: "t_1", blockId: "b_1", actorId: "u_b", excerpt: "Hi", createdAt: "2026-12-12T10:00:00Z", read: false });
    expect(list.map((x) => [x.id, x.read])).toEqual([["new", false], ["old", true]]);
  });

  it("marks notifications read and unread, each change queued", async () => {
    const { rows } = setup();
    note(rows, { id: "a" });
    note(rows, { id: "b" });
    await rows.notificationWrites.mark(["a", "b"], true);
    expect((await rows.notifications("w_1")).every((x) => x.read)).toBe(true);
    await rows.notificationWrites.mark(["a"], false);
    expect(rows.queue).toEqual(["a", "b", "a"].map((id) => ({ op: "PATCH", table: "notification", id })));
    expect((await rows.notifications("w_1")).find((x) => x.id === "a")!.read).toBe(false);
  });

  it("titles a guest's from their own row of the page", async () => {
    const { rows } = setup();
    rows.put("guest_page", { id: "u:p_g", page_id: "p_g", workspace_id: "w_1", title: "Shared", trashed_at: null });
    note(rows, { page_id: "p_g" });
    expect((await rows.notifications("w_1")).map((x) => x.title)).toEqual(["Shared"]);
  });
});

describe("positive, email (M5 PR 3)", () => {
  it("is on until they say no, for that workspace alone, each choice queued", async () => {
    const { rows } = setup();
    expect(await rows.elsewhere("w_1")).toEqual(ELSEWHERE_DEFAULT);
    await rows.notificationWrites.setElsewhere("u_1", "w_1", "email", false);
    expect([await rows.elsewhere("w_1"), await rows.elsewhere("w_2")]).toEqual([{ ...ELSEWHERE_DEFAULT, email: false }, ELSEWHERE_DEFAULT]);
    await rows.notificationWrites.setElsewhere("u_1", "w_1", "email", true);
    expect(await rows.elsewhere("w_1")).toEqual(ELSEWHERE_DEFAULT);
    expect(rows.queue).toEqual([{ op: "PUT", table: "notification_setting", id: "u_1:w_1" }, { op: "PATCH", table: "notification_setting", id: "u_1:w_1" }]);
    expect(rows.db.prepare("SELECT workspace_id, email FROM notification_setting").all()).toEqual([{ workspace_id: "w_1", email: 1 }]);
  });
});

describe("positive, Slack (M5 PR 5)", () => {
  it("names the team the workspace is connected to, and turns messages off and on without writing email", async () => {
    const { rows } = setup();
    rows.put("workspace", { id: "w_1", name: "Studio", slack_team: "Acme" });
    expect(await rows.elsewhere("w_1")).toEqual({ email: true, slack: true, slackTeam: "Acme" });
    await rows.notificationWrites.setElsewhere("u_1", "w_1", "slack", false);
    expect(await rows.elsewhere("w_1")).toEqual({ email: true, slack: false, slackTeam: "Acme" });
    expect(rows.db.prepare("SELECT email, slack FROM notification_setting").all()).toEqual([{ email: null, slack: 0 }]);
    await rows.notificationWrites.setElsewhere("u_1", "w_1", "slack", true);
    expect((await rows.elsewhere("w_1")).slack).toBe(true);
  });
});

describe("positive, AI notices (M6 PR 2c)", () => {
  it("lists a notice about the workspace's AI, which has no page, with the rest", async () => {
    const { rows } = setup();
    note(rows, { id: "page" });
    note(rows, { id: "ai", page_id: null, kind: "ai_limit", thread_id: null, block_id: null, actor_id: null, excerpt: "80", created_at: "2026-12-12T11:00:00Z" });
    const list = await rows.notifications("w_1");
    expect(list.map((x) => x.id)).toEqual(["ai", "page"]);
    expect(list[0]).toMatchObject({ kind: "ai_limit", pageId: null, title: "", excerpt: "80", read: false });
  });
});

describe("negative", () => {
  it("queues nothing for the choice already made", async () => {
    const { rows } = setup();
    rows.put("notification_setting", { id: "u_1:w_1", workspace_id: "w_1", email: 0 });
    await rows.notificationWrites.setElsewhere("u_1", "w_1", "email", false);
    expect(rows.queue).toEqual([]);
  });

  it("leaves out ones whose page is in the trash or not on the device, and kinds it doesn't know", async () => {
    const { rows, page } = setup();
    page("p_t", { trashed_at: "2026-12-12" });
    rows.put("guest_page", { id: "u:p_gt", page_id: "p_gt", workspace_id: "w_1", title: "x", trashed_at: "2026-12-12" });
    for (const page_id of ["p_t", "p_gt", "p_none"]) note(rows, { page_id });
    note(rows, { kind: "birthday" });
    // Only a notice about AI goes without a page.
    note(rows, { kind: "reply", page_id: null });
    expect(await ids(rows)).toEqual([]);
    page("p_t", { trashed_at: null });
    expect(await ids(rows)).toHaveLength(1);
  });

  it("queues nothing for one already marked, or gone", async () => {
    const { rows } = setup();
    note(rows, { id: "a", read_at: "2026-12-12T09:30:00Z" });
    await rows.notificationWrites.mark(["a", "gone"], true);
    await rows.notificationWrites.mark([], true);
    expect(rows.queue).toEqual([]);
  });
});

describe("edge cases", () => {
  it("marks many in batches the server takes", async () => {
    const { rows } = setup();
    const many = Array.from({ length: MARK_BATCH + 1 }, (_, i) => `m_${i}`);
    rows.batch(() => many.forEach((id) => note(rows, { id })));
    const sizes: number[] = [];
    const writes = notificationWrites({
      writeTransaction: async (work) => {
        let size = 0;
        const result = await work({ getAll: async <T,>() => [{ read: 0 }] as T[], execute: async () => void size++ });
        sizes.push(size);
        return result;
      },
    });
    await writes.mark(many, true);
    expect(sizes).toEqual([MARK_BATCH, 1]);
    await rows.notificationWrites.mark(many, true);
    expect(rows.queue).toHaveLength(MARK_BATCH + 1);
  });

  it("gives an untitled page and a missing excerpt as empty", async () => {
    const { rows, page } = setup();
    page("p_1", { title: null });
    note(rows, { excerpt: null });
    expect((await rows.notifications("w_1"))[0]).toMatchObject({ title: "", excerpt: "" });
  });
});

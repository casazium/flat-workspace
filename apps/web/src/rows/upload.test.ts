import type { PowerSyncDatabase } from "@powersync/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueDb } from "./queue-testing.ts";
import { CHANGES_BY, coversAll, opIdOf, RetryLater, saved, uploader, type UploadDb, type UploaderOptions } from "./upload.ts";
import { metadata, readQueue, recordUnsaved, type Unsaved } from "./writes.ts";

/**
 * The connector's upload (M2 PR 10b) on PowerSync's real queue, against a stand-in apps/server: what it sends, and what
 * each answer does to the queue and the "couldn't save" list.
 */
let q: Awaited<ReturnType<typeof queueDb>>;
let db: PowerSyncDatabase;
beforeEach(async () => {
  q = await queueDb();
  db = q.db;
});
afterEach(async () => q.close());

type Sent = { url: string; init: RequestInit; body: { installId: string; ops: Array<{ op: string; table: string; id: string; data: Record<string, unknown>; metadata?: string }> } };
/** apps/server: `answer` gives the status and body for each request it sees. */
function server(answer: (body: Sent["body"], n: number) => { status: number; body?: unknown } | Error) {
  const sent: Sent[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Sent["body"];
    sent.push({ url, init, body });
    const a = answer(body, sent.length);
    if (a instanceof Error) throw a;
    return new Response(a.body === undefined ? "not json" : JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { sent, fetcher };
}
const opIds = (body: Sent["body"]) => body.ops.map((o) => JSON.parse(o.metadata!).opId as string);
const all = (status: string) => (body: Sent["body"]) => ({ status: 200, body: { results: opIds(body).map((opId) => ({ opId, status })) } });

let n = 0;
const write = (sql: string, params: unknown[] = []) => db.execute(sql, params);
const meta = () => metadata(`o_${++n}`, 1_765_000_000_000);
const addPage = (id: string, title = "T") => write("INSERT INTO page (id, workspace_id, scope, title, sort_key, _metadata) VALUES (?, 'w_1', 'workspace', ?, 'a0000', ?)", [id, title, meta()]);
const rename = (id: string, title: string) => write("UPDATE page SET title = ?, _metadata = ? WHERE id = ?", [title, meta(), id]);

function upload(fetcher: typeof fetch, over: Partial<UploaderOptions> = {}) {
  const signedOut: number[] = [];
  const options: UploaderOptions = {
    origin: "https://app.example.test",
    installId: "i_1",
    userId: "u_1",
    fetcher,
    signedIn: async () => true,
    onSignedOut: () => signedOut.push(1),
    record: (entries) => recordUnsaved((sql, params) => db.execute(sql, params), entries),
    now: () => Date.UTC(2026, 11, 8, 12),
    ...over,
  };
  return { run: () => uploader(options)(db as unknown as UploadDb), uploadData: uploader(options), signedOut };
}
const reads = () => readQueue((sql, params) => db.getAll(sql, params));
const listed = async () => (await reads().unsaved()).map((u: Unsaved) => ({ rowId: u.rowId, op: u.op, status: u.status, reason: u.reason }));

describe("positive", () => {
  it("sends the head transaction as JSON on the app's origin, with the install and each change's metadata, and completes it", async () => {
    await addPage("p_1", "One");
    const { sent, fetcher } = server(all("applied"));
    await upload(fetcher).run();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://app.example.test/api/sync/upload");
    expect(sent[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", [CHANGES_BY]: "u_1" } });
    expect(sent[0]!.body).toEqual({
      installId: "i_1",
      ops: [{ op: "PUT", table: "page", id: "p_1", data: { workspace_id: "w_1", scope: "workspace", title: "One", sort_key: "a0000" }, metadata: expect.stringMatching(/"opId":"o_\d+"/) }],
    });
    expect(await reads().unsent()).toBe(0);
    expect(await listed()).toEqual([]);
  });

  it("completes a transaction with one refused change among several, and lists only that one, with the server's reason", async () => {
    await addPage("p_1");
    await q.drain();
    await db.writeTransaction(async (tx) => {
      await tx.execute("UPDATE page SET title = 'a', _metadata = ? WHERE id = 'p_1'", [meta()]);
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key, _metadata) VALUES ('p_2', 'w_1', 'workspace', '', 'a0001', ?)", [meta()]);
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key, _metadata) VALUES ('p_3', 'w_1', 'workspace', '', 'a0002', ?)", [meta()]);
    });
    const { sent, fetcher } = server((body) => ({
      status: 200,
      body: { results: opIds(body).map((opId, i) => (i === 1 ? { opId, status: "rejected:forbidden", reason: "you can't create pages here" } : { opId, status: "applied" })) },
    }));
    await upload(fetcher).run();
    expect(sent[0]!.body.ops.map((o) => `${o.op} ${o.id}`)).toEqual(["PATCH p_1", "PUT p_2", "PUT p_3"]);
    expect(await listed()).toEqual([{ rowId: "p_2", op: "PUT", status: "rejected:forbidden", reason: "you can't create pages here" }]);
    expect(await reads().unsent()).toBe(0);
  });

  it("takes a duplicate of an applied change as saved, and lists a duplicate of a refused one under the first refusal", async () => {
    await addPage("p_1");
    await addPage("p_2");
    const { fetcher } = server((body, i) => ({
      status: 200,
      body: { results: opIds(body).map((opId) => (i === 1 ? { opId, status: "duplicate", originalStatus: "applied" } : { opId, status: "duplicate", originalStatus: "rejected:not_found" })) },
    }));
    const { run } = upload(fetcher);
    await run();
    await run();
    expect(await listed()).toEqual([{ rowId: "p_2", op: "PUT", status: "rejected:not_found", reason: null }]);
  });

  it("doesn't send who made a page, which the device notes for itself, and sends who made a link", async () => {
    await db.writeTransaction(async (tx) => {
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key, created_by, _metadata) VALUES ('p_1', 'w_1', 'workspace', 'Mine', 'a0000', 'u_1', ?)", [meta()]);
      await tx.execute("INSERT INTO page_link (id, page_id, workspace_id, created_by, _metadata) VALUES ('l_1', 'p_1', 'w_1', 'u_1', ?)", [meta()]);
    });
    const { sent, fetcher } = server(all("applied"));
    await upload(fetcher).run();
    expect(sent[0]!.body.ops.map((o) => o.data)).toEqual([
      { workspace_id: "w_1", scope: "workspace", title: "Mine", sort_key: "a0000" },
      { page_id: "p_1", workspace_id: "w_1", created_by: "u_1" },
    ]);
    expect(await db.getAll("SELECT created_by AS by FROM page WHERE id = 'p_1'")).toEqual([{ by: "u_1" }]);
  });

  it("asks nothing of the server when the queue is empty", async () => {
    const { sent, fetcher } = server(all("applied"));
    await upload(fetcher).run();
    expect(sent).toEqual([]);
  });
});

describe("negative", () => {
  it("keeps the change and says someone else is signed in when a 401 isn't about this person's session (decision 0121)", async () => {
    await addPage("p_1");
    const { fetcher } = server(() => ({ status: 401 }));
    for (const [who, heard] of [["u_2", [true]], ["u_1", []], [true, []], [false, [undefined]]] as const) {
      const out: unknown[] = [];
      await expect(upload(fetcher, { signedIn: async () => who, onSignedOut: (other) => out.push(other) }).run()).rejects.toBeInstanceOf(RetryLater);
      expect(out, String(who)).toEqual(heard);
    }
    expect([await reads().unsent(), await listed()]).toEqual([1, []]);
  });

  it("keeps the transaction for a retry when the server can't be reached or fails", async () => {
    await addPage("p_1");
    for (const answer of [new TypeError("network down"), { status: 500 }, { status: 503, body: { error: "busy" } }]) {
      const { fetcher } = server(() => answer);
      // One try before giving up on a bad request: these must still be retried, for as long as they last.
      await expect(upload(fetcher, { maxBadAttempts: 1 }).run()).rejects.toBeInstanceOf(RetryLater);
    }
    expect(await reads().unsent()).toBe(1);
    expect(await listed()).toEqual([]);
  });

  it("on 401, says the account is signed out only when apps/server confirms it, and keeps the change on the device either way", async () => {
    await addPage("p_1");
    const { fetcher } = server(() => ({ status: 401, body: { error: "sign in first" } }));
    const gone = upload(fetcher, { signedIn: async () => false });
    await expect(gone.run()).rejects.toThrow("signed out");
    expect(gone.signedOut).toEqual([1]);
    const fine = upload(fetcher, { signedIn: async () => true });
    await expect(fine.run()).rejects.toBeInstanceOf(RetryLater);
    // Can't ask, so it can't be sure: no sign-out.
    const unsure = upload(fetcher, { signedIn: async () => Promise.reject(new Error("offline")) });
    await expect(unsure.run()).rejects.toBeInstanceOf(RetryLater);
    expect(fine.signedOut).toEqual([]);
    expect(unsure.signedOut).toEqual([]);
    expect(await reads().unsent()).toBe(1);
  });

  it("retries a request the server won't take, then lists every change in it and moves the queue on", async () => {
    await db.writeTransaction(async (tx) => {
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key, _metadata) VALUES ('p_1', 'w_1', 'workspace', '', 'a', ?)", [meta()]);
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key, _metadata) VALUES ('p_2', 'w_1', 'workspace', '', 'b', ?)", [meta()]);
    });
    await addPage("p_3");
    const { sent, fetcher } = server((body) => (body.ops.length === 2 ? { status: 400, body: { error: "ops[0]: unknown table" } } : all("applied")(body)));
    const { uploadData } = upload(fetcher);
    const run = () => uploadData(db as unknown as UploadDb);
    await expect(run()).rejects.toBeInstanceOf(RetryLater);
    await expect(run()).rejects.toBeInstanceOf(RetryLater);
    await run();
    expect(await listed()).toEqual([
      { rowId: "p_1", op: "PUT", status: "rejected:request", reason: "the server refused the request (400)" },
      { rowId: "p_2", op: "PUT", status: "rejected:request", reason: "the server refused the request (400)" },
    ]);
    // The poisoned transaction no longer blocks the next one.
    await run();
    expect(sent.map((s) => s.body.ops.map((o) => o.id).join())).toEqual(["p_1,p_2", "p_1,p_2", "p_1,p_2", "p_3"]);
    expect(await reads().unsent()).toBe(0);
  });

  it("treats an answer that doesn't name every change exactly once as one the server won't take", async () => {
    const answers: Array<(body: Sent["body"]) => unknown> = [
      () => undefined,
      () => ({ results: "no" }),
      () => ({ results: [] }),
      (b) => ({ results: [...opIds(b), "o_extra"].map((opId) => ({ opId, status: "applied" })) }),
      (b) => ({ results: [{ opId: "o_other", status: "applied" }, ...opIds(b).slice(1).map((opId) => ({ opId, status: "applied" }))] }),
      (b) => ({ results: opIds(b).map((opId) => ({ opId, status: 7 })) }),
      (b) => ({ results: opIds(b).map((opId) => ({ opId: 7, status: "applied" })) }),
      (b) => ({ results: [null] }),
    ];
    for (const answer of answers) {
      await addPage(`p_${++n}`);
      const { fetcher } = server((body) => ({ status: 200, body: answer(body) }));
      await upload(fetcher, { maxBadAttempts: 1 }).run();
    }
    const list = await listed();
    expect(list).toHaveLength(answers.length);
    for (const entry of list) expect(entry).toMatchObject({ status: "rejected:request", reason: "the server's answer didn't cover every change" });
    expect(await reads().unsent()).toBe(0);
  });

  it("lists a status it doesn't know as a refusal", async () => {
    await addPage("p_1");
    await rename("p_1", "x");
    const { fetcher } = server((body) => ({ status: 200, body: { results: opIds(body).map((opId) => ({ opId, status: "conflict" })) } }));
    const { run } = upload(fetcher);
    await run();
    await run();
    expect((await listed()).map((e) => e.status)).toEqual(["conflict", "conflict"]);
  });
});

describe("edge cases", () => {
  it("counts bad answers per transaction: a new head starts again, and a good answer clears the count", async () => {
    await addPage("p_a");
    await addPage("p_b");
    let bad = true;
    const { fetcher } = server((body) => (bad ? { status: 422, body: {} } : all("applied")(body)));
    const { uploadData } = upload(fetcher, { maxBadAttempts: 2 });
    const run = () => uploadData(db as unknown as UploadDb);
    await expect(run()).rejects.toBeInstanceOf(RetryLater);
    bad = false;
    await run();
    bad = true;
    // p_b's first bad answer is its first, not p_a's second.
    await expect(run()).rejects.toBeInstanceOf(RetryLater);
    await run();
    expect(await listed()).toEqual([{ rowId: "p_b", op: "PUT", status: "rejected:request", reason: "the server refused the request (422)" }]);
  });

  it("starts counting again when the head changes under it, as when the queue is emptied", async () => {
    await addPage("p_a");
    const { fetcher } = server(() => ({ status: 400 }));
    const { uploadData } = upload(fetcher, { maxBadAttempts: 2 });
    const run = () => uploadData(db as unknown as UploadDb);
    await expect(run()).rejects.toBeInstanceOf(RetryLater);
    // p_a leaves the queue some other way (a sign-out empties it), and p_b is the head.
    await q.drain();
    await addPage("p_b");
    await expect(run()).rejects.toBeInstanceOf(RetryLater);
    expect(await listed()).toEqual([]);
  });

  it("sends the changes that have an opId, and lists one without, so a bug can't block the queue", async () => {
    await db.writeTransaction(async (tx) => {
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key) VALUES ('p_bare', 'w_1', 'workspace', '', 'a')");
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key, _metadata) VALUES ('p_ok', 'w_1', 'workspace', '', 'b', ?)", [meta()]);
    });
    const { sent, fetcher } = server(all("applied"));
    await upload(fetcher).run();
    expect(sent[0]!.body.ops.map((o) => o.id)).toEqual(["p_ok"]);
    expect(await listed()).toEqual([{ rowId: "p_bare", op: "PUT", status: "rejected:invalid", reason: "the change has no id" }]);
  });

  it("lists a transaction of only changes without an opId without asking the server, and lists them too when a request is given up on", async () => {
    await write("INSERT INTO page (id, workspace_id, scope, title, sort_key) VALUES ('p_bare', 'w_1', 'workspace', '', 'a')");
    const quiet = server(all("applied"));
    await upload(quiet.fetcher).run();
    expect(quiet.sent).toEqual([]);
    await db.writeTransaction(async (tx) => {
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key) VALUES ('p_bare2', 'w_1', 'workspace', '', 'b')");
      await tx.execute("INSERT INTO page (id, workspace_id, scope, title, sort_key, _metadata) VALUES ('p_ok', 'w_1', 'workspace', '', 'c', ?)", [meta()]);
    });
    const refusing = server(() => ({ status: 400 }));
    await upload(refusing.fetcher, { maxBadAttempts: 1 }).run();
    // Entries made at the same moment list by id, and those without an opId get ids of their own.
    expect((await listed()).map((e) => `${e.rowId} ${e.status}`).sort()).toEqual(["p_bare rejected:invalid", "p_bare2 rejected:invalid", "p_ok rejected:request"]);
  });

  it("sends a delete, which has no columns, with empty data and its metadata, and lists a duplicate with no first result as such", async () => {
    await addPage("p_1");
    await q.drain();
    await write("UPDATE page SET _deleted = TRUE, _metadata = ? WHERE id = 'p_1'", [meta()]);
    const { sent, fetcher } = server((body) => ({ status: 200, body: { results: opIds(body).map((opId) => ({ opId, status: "duplicate" })) } }));
    await upload(fetcher).run();
    expect(sent[0]!.body.ops).toEqual([{ op: "DELETE", table: "page", id: "p_1", data: {}, metadata: expect.stringMatching(/"opId"/) }]);
    expect(await listed()).toEqual([{ rowId: "p_1", op: "DELETE", status: "duplicate", reason: null }]);
  });

  it("reads opIds from metadata, and none from metadata that isn't an object with one", () => {
    expect(opIdOf('{"opId":"o_1","createdAt":1}')).toBe("o_1");
    for (const bad of [undefined, "", "{", "null", "[]", '{"opId":""}', '{"opId":7}', '"o_1"']) expect(opIdOf(bad), String(bad)).toBeNull();
  });

  it("covers a set of opIds only with one result each, in any order", () => {
    expect(coversAll(["a", "b"], [{ opId: "b", status: "applied" }, { opId: "a", status: "applied" }])).toBe(true);
    expect(coversAll([], [])).toBe(true);
    expect(coversAll(["a", "b"], [{ opId: "a", status: "applied" }, { opId: "a", status: "applied" }])).toBe(false);
    expect(coversAll(["a"], {})).toBe(false);
    expect(saved({ opId: "a", status: "applied" })).toBe(true);
    expect(saved({ opId: "a", status: "duplicate" })).toBe(false);
    expect(saved({ opId: "a", status: "duplicate", originalStatus: "expired" })).toBe(false);
  });

  it("uses the global fetch by default", async () => {
    await addPage("p_1");
    const original = globalThis.fetch;
    const urls: string[] = [];
    const by: unknown[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      urls.push(url);
      // Encoded: a header holds only plain characters.
      by.push(new Headers(init.headers).get(CHANGES_BY));
      return new Response(JSON.stringify(all("applied")(JSON.parse(init.body as string) as Sent["body"]).body), { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await uploader({ origin: "", installId: "i_1", userId: "ü 1", signedIn: async () => true, onSignedOut: () => {}, record: async () => {} })(db as unknown as UploadDb);
    } finally {
      globalThis.fetch = original;
    }
    expect(urls).toEqual(["/api/sync/upload"]);
    expect(by).toEqual(["%C3%BC%201"]);
  });
});

import { CopiesBusy, NotCopied } from "@workspace/editor/tiptap";
import { describe, expect, it } from "vitest";
import { attachmentUrl, linkAttachments, MAX_ATTACHMENT_BYTES, memberAttachments, NO_ROOM_TO_COPY_TEXT, TOO_LARGE_TO_COPY_TEXT, OFFLINE_TEXT, refusal, SCANNER_DOWN_TEXT, SCANNING_BUSY_TEXT, TOO_LARGE_TEXT, versionAttachments } from "./source.ts";

/** Where the app reads and stores attachments (M4 PR 1; decision 0060): members by cookie, link viewers by token. */

type Call = { url: string; init: RequestInit };
function fake(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return answer(call);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const stored = { id: "a_stored0000000000001", name: "a.png", size: 4, mediaType: "image/png" };
const file = (name = "a.png", size = 4) => new File([new Uint8Array(size)], name);
/** Object URLs handed out and released, without a browser. */
function urls() {
  let n = 0;
  const live = new Set<string>();
  return { live, createObjectURL: () => (live.add(`blob:${++n}`), `blob:${n}`), revokeObjectURL: (url: string) => void live.delete(url) };
}

describe("positive", () => {
  it("reads a member's attachments at their API address", () => {
    expect(memberAttachments("p_1").url("a_x0000000000000000001")).toBe("/api/attachments/a_x0000000000000000001");
    expect(attachmentUrl("a/b")).toBe("/api/attachments/a%2Fb");
  });

  it("uploads a file's bytes to the page it's on, named, as a plain byte stream", async () => {
    const { calls, fetcher } = fake(() => json(201, stored));
    const source = memberAttachments("p_plan", { fetcher, online: () => true });
    const f = file("Résumé 1.png");
    expect(await source.upload!(f)).toEqual(stored);
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, "http://localhost");
    expect(url.pathname).toBe("/api/attachments");
    expect(Object.fromEntries(url.searchParams)).toEqual({ page: "p_plan", name: "Résumé 1.png" });
    expect(calls[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", headers: { "content-type": "application/octet-stream" } });
    expect(calls[0]!.init.body).toBe(f);
  });

  it("fetches a link viewer's file with the link's token and no cookie, once, and releases it when closed", async () => {
    const { calls, fetcher } = fake(() => new Response(new Blob(["png"])));
    const made = urls();
    const source = linkAttachments(async () => "sync-token", { fetcher, urls: made });
    const first = await source.url("a_link00000000000001");
    expect(first).toBe("blob:1");
    expect(await source.url("a_link00000000000001")).toBe("blob:1");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/attachments/a_link00000000000001");
    expect(calls[0]!.init).toMatchObject({ credentials: "omit", headers: { authorization: "Bearer sync-token" } });
    expect(source.upload).toBeUndefined();
    source.dispose();
    expect(made.live.size).toBe(0);
  });
});

describe("negative", () => {
  it("refuses to upload offline, or a file over the limit, without asking the server", async () => {
    const { calls, fetcher } = fake(() => json(201, stored));
    await expect(memberAttachments("p", { fetcher, online: () => false }).upload!(file())).rejects.toThrow(OFFLINE_TEXT);
    await expect(memberAttachments("p", { fetcher, online: () => true }).upload!(file("big.bin", MAX_ATTACHMENT_BYTES + 1))).rejects.toThrow(TOO_LARGE_TEXT);
    expect(calls).toHaveLength(0);
  });

  it("says why the server refused, in the person's words", async () => {
    const cases: Array<[number, unknown, RegExp]> = [
      [413, { error: "this workspace's storage is full" }, /storage is full/],
      [413, { error: "files may be at most 26214400 bytes" }, /at most 25 MB/],
      [403, { error: "you can only view this page" }, /only view this page/],
      [404, { error: "page not found" }, /isn't available/],
      [401, {}, /Sign in again/],
      [503, { error: "x" }, /isn't set up to store files/],
      [503, { error: "file uploads aren't set up on this server" }, /isn't set up to store files/],
      [503, { error: "files can't be checked for malware right now; try again in a minute" }, /can't be checked for malware right now, so none can be added/],
      [422, { error: "this file holds malware (Win.Test.EICAR_HDB-1), so it wasn't added" }, /^This file holds malware \(Win\.Test\.EICAR_HDB-1\), so it wasn't added\.$/],
      [422, { error: "something else" }, /answered 422/],
      [429, { error: "you have files being checked already" }, /still being checked/],
      [500, "oops", /answered 500/],
      [200, stored, /answered 200/],
      [201, { id: "a_x" }, /answered 201/],
    ];
    for (const [status, body, message] of cases) {
      const { fetcher } = fake(() => json(status, body));
      await expect(memberAttachments("p", { fetcher, online: () => true }).upload!(file()), String(status)).rejects.toThrow(message);
    }
  });

  it("says so when the server can't be reached, or answers with something that isn't JSON", async () => {
    const down = fake(() => Promise.reject(new TypeError("Failed to fetch")));
    await expect(memberAttachments("p", { fetcher: down.fetcher, online: () => true }).upload!(file())).rejects.toThrow("Can't reach the server");
    const html = fake(() => new Response("<html>", { status: 502 }));
    await expect(memberAttachments("p", { fetcher: html.fetcher, online: () => true }).upload!(file())).rejects.toThrow("answered 502");
  });

  it("fails a link viewer's file the server refuses, or once the link stops working, and tries again next time", async () => {
    let status = 404;
    const { calls, fetcher } = fake(() => new Response("x", { status }));
    const source = linkAttachments(async () => "t", { fetcher, urls: urls() });
    await expect(source.url("a_gone00000000000001")).rejects.toThrow("answered 404");
    status = 200;
    await expect(source.url("a_gone00000000000001")).resolves.toBe("blob:1");
    expect(calls).toHaveLength(2);
    const stopped = linkAttachments(async () => "", { fetcher, urls: urls() });
    await expect(stopped.url("a_any000000000000001")).rejects.toThrow("stopped working");
    expect(calls).toHaveLength(2);
  });
});

describe("edge cases", () => {
  it("asks once more with a new token when the server refuses one before it lapses, as after a deploy (M7 PR 6f)", async () => {
    const { calls, fetcher } = fake((call) => new Response(new Blob(["png"]), { status: (call.init.headers as Record<string, string>)["authorization"] === "Bearer old" ? 401 : 200 }));
    let token = "old";
    let refusals = 0;
    const tokens = Object.assign(async () => token, {
      refused: () => {
        refusals++;
        token = "new";
      },
    });
    await expect(linkAttachments(tokens, { fetcher, urls: urls() }).url("a_key00000000000001")).resolves.toBe("blob:1");
    expect(calls.map((c) => (c.init.headers as Record<string, string>)["authorization"])).toEqual(["Bearer old", "Bearer new"]);
    expect(refusals).toBe(1);
    // Refused again: given up, not asked for ever.
    const stuck = Object.assign(async () => "old", { refused: () => void refusals++ });
    await expect(linkAttachments(stuck, { fetcher, urls: urls() }).url("a_key00000000000002")).rejects.toThrow("answered 401");
    expect(refusals).toBe(2);
  });

  it("doesn't count a failure other than 401 as a refused token, nor ask again (M7 PR 6f)", async () => {
    const { calls, fetcher } = fake(() => new Response("", { status: 500 }));
    let refusals = 0;
    const tokens = Object.assign(async () => "t", { refused: () => void refusals++ });
    await expect(linkAttachments(tokens, { fetcher, urls: urls() }).url("a_key00000000000003")).rejects.toThrow("answered 500");
    expect([calls.length, refusals]).toEqual([1, 0]);
  });

  it("takes an empty file, and one of exactly the limit", async () => {
    const { calls, fetcher } = fake(() => json(201, stored));
    const source = memberAttachments("p", { fetcher, online: () => true });
    await source.upload!(file("empty", 0));
    await source.upload!(file("max", MAX_ATTACHMENT_BYTES));
    expect(calls).toHaveLength(2);
  });

  it("passes an error handler through, and leaves it out when none is given", () => {
    const seen: string[] = [];
    const source = memberAttachments("p", { onError: (m) => seen.push(m) });
    source.onError!("x", file());
    expect(seen).toEqual(["x"]);
    expect("onError" in memberAttachments("p")).toBe(false);
  });

  it("makes no blob URL for a file that arrives after the page closed", async () => {
    let release!: () => void;
    const { fetcher } = fake(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return new Response(new Blob(["x"]));
    });
    const made = urls();
    const source = linkAttachments(async () => "t", { fetcher, urls: made });
    const pending = source.url("a_late00000000000001");
    await new Promise((resolve) => setTimeout(resolve, 0));
    source.dispose();
    release();
    await expect(pending).rejects.toThrow("closed");
    expect(made.live.size).toBe(0);
  });
});

/** Whether a file holds malware (M7 PR 6c), asked by members with their cookie and by link viewers with the token. */
describe("positive, malware state (M7 PR 6c)", () => {
  it("asks a member's state with their cookie, and a link viewer's with the token", async () => {
    const m = fake(() => json(200, { malware: true }));
    expect(await memberAttachments("p", { fetcher: m.fetcher }).state!("a_x0000000000000000001")).toEqual({ malware: true, missing: false });
    expect(m.calls[0]).toMatchObject({ url: "/api/attachments/a_x0000000000000000001/state", init: { credentials: "same-origin" } });
    const l = fake(() => json(200, { malware: false }));
    expect(await linkAttachments(async () => "tok", { fetcher: l.fetcher }).state!("a_y0000000000000000002")).toEqual({ malware: false, missing: false });
    expect(l.calls[0]!.url).toBe("/api/attachments/a_y0000000000000000002/state");
    expect(l.calls[0]!.init).toMatchObject({ credentials: "omit", headers: { authorization: "Bearer tok" } });
  });

  it("says a file the server doesn't have for this reader is missing, to members and link viewers (decision 0151)", async () => {
    const gone = () => fake(() => json(404, { error: "attachment not found" })).fetcher;
    const answer = { malware: false, missing: true };
    expect(await memberAttachments("p", { fetcher: gone() }).state!("a_x0000000000000000001")).toEqual(answer);
    expect(await linkAttachments(async () => "tok", { fetcher: gone() }).state!("a_x0000000000000000001")).toEqual(answer);
  });
});

describe("negative, malware state (M7 PR 6c)", () => {
  it("doesn't call a file missing when the server can't be reached, or a proxy answers for it", async () => {
    const offline = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
    await expect(memberAttachments("p", { fetcher: offline }).state!("a_x0000000000000000001")).rejects.toThrow("Failed to fetch");
    for (const answer of [new Response("<h1>Not found</h1>", { status: 404 }), json(404, { error: "no route" }), json(404, null)]) {
      await expect(memberAttachments("p", { fetcher: fake(() => answer).fetcher }).state!("a_x0000000000000000001")).rejects.toThrow("404");
    }
  });

  it("asks once more with a new token when a link viewer's is refused, as a file's bytes do", async () => {
    let refused = 0;
    const tokens = Object.assign(async () => (refused === 0 ? "old" : "new"), { refused: () => void refused++ });
    const { calls, fetcher } = fake((call) => ((call.init.headers as Record<string, string>)["authorization"] === "Bearer old" ? json(401, { error: "expired" }) : json(200, { malware: true })));
    expect(await linkAttachments(tokens, { fetcher }).state!("a_x0000000000000000001")).toEqual({ malware: true, missing: false });
    expect([calls.length, refused]).toEqual([2, 1]);
  });

  it("fails on a refusal or an unclear answer, so the view says nothing more", async () => {
    for (const [status, body] of [[401, { error: "sign in" }], [403, {}], [429, {}], [500, {}], [503, {}], [200, {}], [200, { malware: "yes" }]] as const) {
      const { fetcher } = fake(() => json(status, body));
      await expect(memberAttachments("p", { fetcher }).state!("a_x0000000000000000001"), `${status} ${JSON.stringify(body)}`).rejects.toThrow();
    }
    await expect(linkAttachments(async () => "", { fetcher: fake(() => json(200, { malware: true })).fetcher }).state!("a_x0000000000000000001")).rejects.toThrow("stopped working");
  });
});

describe("edge cases, malware state (M7 PR 6c)", () => {
  it("tells the two 503s apart by the server's words, and keeps the other refusals' texts", () => {
    expect(refusal(503, undefined)).toBe("This server isn't set up to store files.");
    expect(refusal(503, "Files can't be checked for MALWARE")).toBe(SCANNER_DOWN_TEXT);
    expect(refusal(429, "you have files being checked already; try again in a moment")).toBe(SCANNING_BUSY_TEXT);
    // Another limit's 429 isn't the scanner's.
    expect(refusal(429, "too many requests")).toBe("The file couldn't be stored (the server answered 429).");
    expect(refusal(429, undefined)).toBe("The file couldn't be stored (the server answered 429).");
    expect(refusal(422, undefined)).toBe("The file couldn't be stored (the server answered 422).");
    expect(refusal(422, "malware")).toBe("Malware.");
  });
});

describe("positive, a version's files (decision 0159)", () => {
  it("reads them as that version's, and takes no uploads", async () => {
    const { calls, fetcher } = fake(() => json(200, { malware: false }));
    const source = versionAttachments("v 1", { fetcher });
    expect(source.url("a_x0000000000000000001")).toBe("/api/attachments/a_x0000000000000000001?version=v+1");
    expect(await source.state!("a_x0000000000000000001")).toEqual({ malware: false, missing: false });
    expect(calls[0]).toMatchObject({ url: "/api/attachments/a_x0000000000000000001/state?version=v+1", init: { credentials: "same-origin" } });
    expect(source.upload).toBeUndefined();
  });
});

describe("negative, a version's files (decision 0159)", () => {
  it("says a file is missing when the server has none, and nothing while it is being looked for", async () => {
    expect(await versionAttachments("v", { fetcher: fake(() => json(404, { error: "attachment not found" })).fetcher }).state!("a")).toEqual({ malware: false, missing: true });
    await expect(versionAttachments("v", { fetcher: fake(() => json(503, { error: "this file is being looked for" })).fetcher }).state!("a")).rejects.toThrow("503");
  });
});

describe("edge cases, a version's files (decision 0159)", () => {
  it("keeps an id or a version with odd characters in its place", () => {
    expect(versionAttachments("a&b=c").url("x/y")).toBe("/api/attachments/x%2Fy?version=a%26b%3Dc");
  });
});

describe("positive, a pasted file's copy (decision 0160)", () => {
  it("asks for this page's own copy, and answers with its id", async () => {
    const { calls, fetcher } = fake(() => json(200, { ...stored, id: "a_mine00000000000001" }));
    expect(await memberAttachments("p_plan", { fetcher, online: () => true }).copy!("a/b")).toBe("a_mine00000000000001");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "/api/attachments/a%2Fb/copies", init: { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: '{"page":"p_plan"}' } });
  });
});

describe("negative, a pasted file's copy (decision 0160)", () => {
  it("says so when the workspace has no room for it", async () => {
    const made = memberAttachments("p", { fetcher: fake(() => json(413, { error: "this workspace's storage is full: it holds 1 of 1 bytes" })).fetcher, online: () => true }).copy!("a_x");
    await expect(made).rejects.toThrow(NO_ROOM_TO_COPY_TEXT);
    await expect(made).rejects.toBeInstanceOf(NotCopied);
  });

  it("says the file is too big when that's why, not that the storage is full", async () => {
    for (const body of [{ error: "files may be at most 10 bytes" }, null]) {
      const made = memberAttachments("p", { fetcher: fake(() => json(413, body)).fetcher, online: () => true }).copy!("a_x");
      await expect(made).rejects.toThrow(TOO_LARGE_TO_COPY_TEXT);
      await expect(made).rejects.toBeInstanceOf(NotCopied);
    }
  });

  it("says the server is busy while it checks this person's other files, which isn't final", async () => {
    const made = memberAttachments("p", { fetcher: fake(() => json(429, { error: "you have files being checked already" })).fetcher, online: () => true }).copy!("a_x");
    await expect(made).rejects.toBeInstanceOf(CopiesBusy);
    await expect(made).rejects.not.toBeInstanceOf(NotCopied);
  });

  it("leaves the file as it is where the page can't be edited any more, or the file holds malware", async () => {
    for (const status of [403, 422]) expect(await memberAttachments("p", { fetcher: fake(() => json(status, { error: "no" })).fetcher, online: () => true }).copy!("a_x")).toBe("a_x");
  });

  it("fails so that it is asked again after any other answer, and offline without asking", async () => {
    const { calls, fetcher } = fake(() => json(200, stored));
    await expect(memberAttachments("p", { fetcher, online: () => false }).copy!("a_x")).rejects.toThrow(OFFLINE_TEXT);
    expect(calls).toEqual([]);
    for (const answer of [json(401, {}), json(404, { error: "page not found" }), json(429, {}), json(503, {}), json(500, "oops"), new Response("<html>"), json(200, { id: 5 })]) {
      const asked = memberAttachments("p", { fetcher: fake(() => answer).fetcher, online: () => true }).copy!("a_x");
      await expect(asked).rejects.toThrow(`answered ${answer.status}`);
      await expect(asked).rejects.not.toBeInstanceOf(NotCopied);
    }
  });
});

describe("edge cases, a pasted file's copy (decision 0160)", () => {
  it("makes copies only for someone on a page they may be able to edit", () => {
    expect(linkAttachments(async () => "t").copy).toBeUndefined();
    expect(versionAttachments("v").copy).toBeUndefined();
  });
});

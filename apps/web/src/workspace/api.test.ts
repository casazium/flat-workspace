import type { Property } from "@workspace/schema";
import { styleNamed } from "@workspace/schema/numbers";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { cellText } from "../database/cells.ts";
import { newProperty } from "../rows/databases.ts";
import { ApiError, SERVER_AWAY, createApi, gatedFetch, NUMBERS_HEADER, STANDS_HEADER, TODAY_HEADER, SIGN_OUT_PENDING_CODE, SIGN_OUT_PENDING_KEY, NEWER_SESSION_MARGIN_MS, unreachable, WORKSPACE_HEADER, type ChatLine, type InlineLine } from "./api.ts";

type Seen = { url: string; init: RequestInit };
function server(status: number, body: unknown, seen: Seen[] = []) {
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(body === undefined ? "not json" : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return createApi(fetcher, "https://app.test");
}
const headers = (s: Seen) => s.init.headers as Record<string, string>;

describe("positive", () => {
  it("sends JSON with the session cookie and returns the payload", async () => {
    const seen: Seen[] = [];
    const api = server(200, { workspace: { id: "w_1", name: "Studio" }, role: "member" }, seen);
    expect(await api.startInvite("SECRET")).toEqual({ workspace: { id: "w_1", name: "Studio" }, role: "member" });
    expect(seen[0]!.url).toBe("https://app.test/api/invites/start");
    expect(seen[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", body: '{"invite":"SECRET"}', headers: { "content-type": "application/json" } });
  });

  it("asks for a new workspace, with the name others see only when given one", async () => {
    const seen: Seen[] = [];
    const api = server(201, { workspace: { id: "w_1", name: "Lab" }, role: "owner" }, seen);
    expect(await api.makeWorkspace({ id: "w_1", name: "Lab" })).toEqual({ workspace: { id: "w_1", name: "Lab" }, role: "owner" });
    await api.makeWorkspace({ id: "w_1", name: "Lab", displayName: "Ada" });
    expect(seen.map((s) => `${s.init.method} ${s.url} ${String(s.init.body)}`)).toEqual([
      'POST https://app.test/api/workspaces {"id":"w_1","name":"Lab"}',
      'POST https://app.test/api/workspaces {"id":"w_1","name":"Lab","displayName":"Ada"}',
    ]);
  });

  it("asks for a page's versions, one of them, and to put one back", async () => {
    const seen: Seen[] = [];
    const api = server(200, { versions: [], more: false, outcome: "restored" }, seen);
    expect(await api.versions("p/1")).toEqual({ versions: [], more: false, outcome: "restored" });
    await api.versions("p_1", "v&1");
    await api.version("p_1", "v1");
    await api.restoreVersion("p_1", "v1");
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")} ${s.init.body ?? ""}`)).toEqual([
      "GET /api/pages/p%2F1/history ",
      "GET /api/pages/p_1/history?after=v%261 ",
      "GET /api/pages/p_1/history/v1 ",
      "POST /api/pages/p_1/history/v1/restore {}",
    ]);
  });

  it("lists where the account is signed in, and ends one session or all the others (M7 PR 6b)", async () => {
    const seen: Seen[] = [];
    const listed = [{ id: "s/1", startedAt: "2026-12-17T09:00:00.000Z", endsAt: "2026-12-24T09:00:00.000Z", browser: "Firefox on macOS", current: true }];
    const api = server(200, { sessions: listed, ended: 2 }, seen);
    api.useWorkspace("w_9");
    expect(await api.sessions()).toEqual(listed);
    expect(await api.endSession("s/1")).toBeUndefined();
    expect(await api.endOtherSessions()).toBe(2);
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")} ${s.init.body ?? ""} ${headers(s)[WORKSPACE_HEADER]}`)).toEqual([
      "GET /api/account/sessions  undefined",
      "DELETE /api/account/sessions/s%2F1  undefined",
      'POST /api/account/sessions/end-all {"keepThis":true} undefined',
    ]);
  });

  it("deletes the workspace in use with its name, reads what deleting the account would do, and deletes it (M7 PR 4)", async () => {
    const seen: Seen[] = [];
    const api = server(200, { blockers: [], deletes: [], signInNeeded: true }, seen);
    api.useWorkspace("w_9");
    expect(await api.deleteWorkspace("Studio")).toBeUndefined();
    expect(await api.accountDeletion()).toEqual({ blockers: [], deletes: [], signInNeeded: true });
    expect(await api.deleteAccount()).toBeUndefined();
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")} ${s.init.body ?? ""} ${headers(s)[WORKSPACE_HEADER]}`)).toEqual([
      'POST /api/workspace/delete {"name":"Studio"} w_9',
      "GET /api/account/deletion  undefined",
      "POST /api/account/delete {} undefined",
    ]);
    const refused = await server(403, { error: "sign in again", code: "sign_in_again" }).deleteAccount().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).code).toBe("sign_in_again");
  });

  it("looks at the trash and deletes from it for good, naming who the app shows as signed in", async () => {
    const seen: Seen[] = [];
    const api = server(200, { deleted: 3, mark: "m" }, seen);
    api.useWorkspace("w_9", "u/ø");
    expect(await api.lookAtTrashed("p_1")).toMatchObject({ mark: "m" });
    await api.lookAtTrash("private");
    expect(await api.deleteForGood("p_1", "m")).toMatchObject({ deleted: 3 });
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")} ${s.init.body ?? ""} ${headers(s)[WORKSPACE_HEADER]} ${headers(s)["x-changes-by"]}`)).toEqual([
      'POST /api/trash/look {"page":"p_1"} w_9 u%2F%C3%B8',
      'POST /api/trash/look {"all":"private"} w_9 u%2F%C3%B8',
      'POST /api/trash/delete {"page":"p_1","mark":"m"} w_9 u%2F%C3%B8',
    ]);
    const refused = await server(409, { error: "it changed", code: "changed" }).deleteForGood("p_1", "m").catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 409, code: "changed", message: "it changed" });
  });

  it("asks about, connects and disconnects Slack for the workspace in use", async () => {
    const seen: Seen[] = [];
    const api = server(200, { available: true, connection: null, url: "https://slack.com/x" }, seen);
    api.useWorkspace("w_9");
    expect(await api.slack()).toMatchObject({ available: true, connection: null });
    expect(await api.connectSlack()).toBe("https://slack.com/x");
    expect(await api.disconnectSlack()).toBeUndefined();
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")} ${s.init.body ?? ""} ${headers(s)[WORKSPACE_HEADER]}`)).toEqual(["GET /api/slack  w_9", "POST /api/slack/connect {} w_9", "DELETE /api/slack  w_9"]);
  });

  it("sends the terms' version with a join, and accepts the terms on their own (decision 0107)", async () => {
    const seen: Seen[] = [];
    const api = server(200, { accepted: "2026-12-20" }, seen);
    await api.redeemInvite("Ada", "2026-12-20");
    await api.redeemInvite(undefined, "2026-12-20");
    expect(await api.acceptTerms("2026-12-20")).toEqual({ accepted: "2026-12-20" });
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")} ${s.init.body ?? ""}`)).toEqual([
      'POST /api/invites/redeem {"terms":"2026-12-20","name":"Ada"}',
      'POST /api/invites/redeem {"terms":"2026-12-20"}',
      'POST /api/terms/accept {"version":"2026-12-20"}',
    ]);
  });

  it("calls each endpoint with the right method, path and body", async () => {
    const seen: Seen[] = [];
    const api = server(200, { success: true, pages: [], ids: [], page: {}, token: "t", expiresAt: "x", members: [], user: {}, workspaces: [], workspace: {}, role: "member" }, seen);
    await api.account();
    await api.requestCode("ada@example.test");
    await api.signIn("ada@example.test", "12345678");
    await api.startInvite("SECRET");
    await api.redeemInvite("Ada");
    await api.redeemInvite();
    await api.signOut();
    expect(await api.syncToken()).toBe("t");
    await api.signInMethods();
    await api.pendingInvite();
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")}`)).toEqual([
      "GET /api/account",
      "POST /api/auth/email-otp/send-verification-otp",
      "POST /api/auth/sign-in/email-otp",
      "POST /api/invites/start",
      "POST /api/invites/redeem",
      "POST /api/invites/redeem",
      "POST /api/auth/sign-out",
      "POST /api/session/token",
      "GET /api/sign-in-methods",
      "GET /api/invites/pending",
    ]);
    expect(seen.map((s) => s.init.body)).toEqual([
      undefined,
      '{"email":"ada@example.test","type":"sign-in"}',
      '{"email":"ada@example.test","otp":"12345678"}',
      '{"invite":"SECRET"}',
      '{"name":"Ada"}',
      "{}",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("names the chosen workspace on sync token requests only", async () => {
    const seen: Seen[] = [];
    const api = server(200, { success: true, pages: [], token: "t", expiresAt: "x", members: [], user: {}, workspaces: [] }, seen);
    expect(api.workspace()).toBeNull();
    api.useWorkspace("w_2");
    expect(api.workspace()).toBe("w_2");
    await api.syncToken();
    await api.account();
    await api.signOut();
    // PowerSync's token names only the account (M2 PR 9a), so it goes without the workspace.
    expect(await api.powersyncToken()).toMatchObject({ token: "t", expiresAt: "x" });
    expect(seen.map((s) => headers(s)[WORKSPACE_HEADER] ?? null)).toEqual(["w_2", null, null, null]);
    expect(seen.at(-1)).toMatchObject({ url: "https://app.test/api/powersync/token", init: { method: "POST" } });
  });
});

describe("positive, link previews", () => {
  it("asks for a link card's title with the page and address in the body, never the address bar (M1b PR 3)", async () => {
    const seen: Seen[] = [];
    const api = server(200, { title: "A post" }, seen);
    api.useWorkspace("w_1");
    expect(await api.linkPreview("p_1", "https://example.com/a?b=c")).toBe("A post");
    // The server reads the session for the workspace in use, as for search.
    expect(headers(seen[0]!)[WORKSPACE_HEADER]).toBe("w_1");
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")} ${s.init.body ?? ""}`)).toEqual([
      `POST /api/link-preview {"pageId":"p_1","url":"https://example.com/a?b=c"}`,
    ]);
    expect(await server(200, { title: null }).linkPreview("p_1", "https://example.com/")).toBeNull();
  });
});

describe("negative, link previews", () => {
  it("passes on the server's refusals, which the editor treats as no title", async () => {
    await expect(server(429, { error: "at most 30 link titles an hour; the card keeps its address" }).linkPreview("p_1", "https://example.com/")).rejects.toMatchObject({ status: 429 });
    await expect(server(404, { error: "link previews are turned off on this server" }).linkPreview("p_1", "https://example.com/")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("positive, templates", () => {
  it("asks for a template's copy with the request in the body and the workspace in use (M1b PR 4)", async () => {
    const seen: Seen[] = [];
    const api = server(201, { pageId: "p_copy" }, seen);
    api.useWorkspace("w_1");
    const request = { requestId: "request-00000001", template: "meeting-notes", destination: "page" as const, parentId: "p_home", today: "2026-12-13" };
    expect(await api.copyTemplate(request)).toBe("p_copy");
    expect(headers(seen[0]!)[WORKSPACE_HEADER]).toBe("w_1");
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")}`)).toEqual(["POST /api/templates"]);
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual(request);
    // A repeat answers 200 with the same page.
    expect(await server(200, { pageId: "p_copy" }).copyTemplate(request)).toBe("p_copy");
  });
});

describe("negative, templates", () => {
  it("passes on the server's refusals with their status", async () => {
    const request = { requestId: "request-00000001", template: "meeting-notes", destination: "top" as const, today: "2026-12-13" };
    await expect(server(403, { error: "templates are for members" }).copyTemplate(request)).rejects.toMatchObject({ status: 403, message: "templates are for members" });
    await expect(server(409, { error: "this request was already used for another template or place; make a new one" }).copyTemplate(request)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("positive, invites", () => {
  it("makes a one-use invite link for the workspace in use, with the role asked for (M2 PR 11a)", async () => {
    const seen: Seen[] = [];
    const made = { invite: { id: "inv_1", role: "guest", expiresAt: "2026-12-15T00:00:00.000Z" }, link: "https://app.test/invite#s" };
    const api = server(201, made, seen);
    api.useWorkspace("w_3");
    expect(await api.createInvite("guest")).toEqual(made);
    expect(seen[0]).toMatchObject({ url: "https://app.test/api/invites", init: { method: "POST", body: '{"role":"guest","uses":1}' } });
    expect(headers(seen[0]!)[WORKSPACE_HEADER]).toBe("w_3");
  });
});

describe("positive, Google", () => {
  it("asks for Google's address with where to come back to, and returns it", async () => {
    const seen: Seen[] = [];
    const api = server(200, { url: "https://accounts.google.com/o/oauth2/v2/auth?state=s", redirect: false }, seen);
    expect(await api.googleUrl("invite")).toBe("https://accounts.google.com/o/oauth2/v2/auth?state=s");
    expect(seen[0]!.url).toBe("https://app.test/api/auth/sign-in/social");
    expect(seen[0]!.init.body).toBe('{"provider":"google","next":"invite"}');
  });
});

describe("negative", () => {
  it("opens no page with a token made for someone else, and says the session is over (decision 0121)", async () => {
    const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
    const theirs = server(200, { token: jwt("u_2"), expiresAt: "x" });
    theirs.useWorkspace("w_1", "u_1");
    expect(await theirs.syncToken().catch((e: unknown) => e)).toMatchObject({ name: "ApiError", status: 401 });
    theirs.useWorkspace("w_1", "u_2");
    expect(await theirs.syncToken()).toBe(jwt("u_2"));
    // With nobody named there's nobody to compare with.
    theirs.useWorkspace("w_1");
    expect(await theirs.syncToken()).toBe(jwt("u_2"));
  });

  it("turns an error response into an ApiError with the server's message and status", async () => {
    const error = await server(401, { error: "sign in first" })
      .account()
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, message: "sign in first", code: null });
  });

  it("reads Better Auth's message and code", async () => {
    await expect(server(400, { message: "Invalid OTP", code: "INVALID_OTP" }).signIn("a@b.test", "1")).rejects.toMatchObject({ status: 400, message: "Invalid OTP", code: "INVALID_OTP" });
  });

  it("reports an unreachable server as status 0", async () => {
    const api = createApi((async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch);
    await expect(api.account()).rejects.toMatchObject({ status: 0, message: "can't reach the server" });
  });

  it("passes on the server's refusal of an invite: an admin may not invite an owner", async () => {
    const api = server(403, { error: "only owners can invite owners" });
    api.useWorkspace("w_1");
    await expect(api.createInvite("owner")).rejects.toMatchObject({ status: 403, message: "only owners can invite owners" });
  });

  it("sends no workspace before one is chosen, or after it is cleared", async () => {
    const seen: Seen[] = [];
    const api = server(200, { token: "t" }, seen);
    await api.syncToken();
    api.useWorkspace("w_1");
    api.useWorkspace(null);
    await api.syncToken();
    expect(seen.map((s) => WORKSPACE_HEADER in headers(s))).toEqual([false, false]);
  });
});

describe("edge cases", () => {
  it("uses a generic message when an error body isn't JSON or has no usable message", async () => {
    await expect(server(404, undefined).account()).rejects.toMatchObject({ status: 404, message: "request failed (404)", code: null });
    await expect(server(500, { error: 42, message: 7, code: 3 }).account()).rejects.toMatchObject({ message: "request failed (500)", code: null });
  });

  it("prefers our message to Better Auth's when an answer has both", async () => {
    await expect(server(429, { error: "too many codes", message: "other" }).requestCode("a@b.test")).rejects.toMatchObject({ message: "too many codes" });
  });

  it("uses the global fetch and a same-origin path by default", async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response('{"user":{},"workspaces":[]}', { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await createApi().account();
    } finally {
      globalThis.fetch = original;
    }
    expect(urls).toEqual(["/api/account"]);
  });
});

/** A server that streams `chunks` as one answer's body, in the pieces given. */
function streaming(chunks: string[], seen: Seen[] = [], status = 200) {
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    });
    return new Response(body, { status, headers: { "content-type": "application/x-ndjson" } });
  }) as unknown as typeof fetch;
  const api = createApi(fetcher, "https://app.test");
  api.useWorkspace("w_1");
  return api;
}
const ask = { pageId: "p_1", action: "improve", selection: "Teh fox", title: "Doc", before: "", after: "" };

describe("positive, AI (M6 PR 1)", () => {
  it("reads a streamed answer line by line, however the lines are cut", async () => {
    const seen: Seen[] = [];
    const lines: InlineLine[] = [];
    const api = streaming(['{"type":"text","text":"Th', 'e"}\n{"type":"text","text":" fox"}\n', '{"type":"done","stop":"end"}'], seen);
    await api.askInline(ask, new AbortController().signal, (l) => lines.push(l));
    expect(lines).toEqual([
      { type: "text", text: "The" },
      { type: "text", text: " fox" },
      { type: "done", stop: "end" },
    ]);
    expect(seen[0]!.url).toBe("https://app.test/api/ai/inline");
    expect(headers(seen[0]!)[WORKSPACE_HEADER]).toBe("w_1");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual(ask);
  });

  it("calls each AI route with the workspace", async () => {
    const seen: Seen[] = [];
    const api = server(200, { models: ["m1"] }, seen);
    api.useWorkspace("w_1");
    await api.aiStatus();
    await api.setAiPrivate(true);
    await api.aiSettings();
    await api.saveAiSettings({ model: "claude-haiku-5-5" });
    expect(await api.checkAi({ mode: "openai-key", key: "sk" })).toEqual(["m1"]);
    await api.saveAiKey({ mode: "endpoint", endpointUrl: "https://llm.example/v1", model: "m1" });
    await api.forgetAiKey();
    await api.aiUsage("2026-12");
    expect(await api.aiUsageCsv()).toBe('{"models":["m1"]}');
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")}`)).toEqual([
      "GET /api/ai",
      "PUT /api/ai/me",
      "GET /api/ai/settings",
      "PUT /api/ai/settings",
      "POST /api/ai/check",
      "POST /api/ai/key",
      "DELETE /api/ai/key",
      "GET /api/ai/usage?month=2026-12",
      "GET /api/ai/usage.csv",
    ]);
    expect(seen.every((s) => headers(s)[WORKSPACE_HEADER] === "w_1")).toBe(true);
  });
});

describe("negative, AI", () => {
  it("a refusal before the answer starts is an ApiError with its code", async () => {
    const api = server(429, { error: "the workspace has reached its AI limit for the month", code: "cap" });
    await expect(api.askInline(ask, new AbortController().signal, () => {})).rejects.toMatchObject({ status: 429, code: "cap", message: "the workspace has reached its AI limit for the month" });
  });

  it("stopping an answer is the abort, not a lost connection", async () => {
    const controller = new AbortController();
    const fetcher = (async (_url: string, init: RequestInit) => {
      controller.abort();
      throw init.signal!.reason;
    }) as unknown as typeof fetch;
    const error = await createApi(fetcher).askInline(ask, controller.signal, () => {}).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ApiError);
    expect((error as Error).name).toBe("AbortError");
  });
});

describe("edge cases, AI", () => {
  it("skips blank lines and reads a last line without its line break", async () => {
    const lines: InlineLine[] = [];
    await streaming(["\n\n", '{"type":"error","code":"busy","message":"slow down","retryAfterS":3}']).askInline(ask, new AbortController().signal, (l) => lines.push(l));
    expect(lines).toEqual([{ type: "error", code: "busy", message: "slow down", retryAfterS: 3 }]);
  });

  it("passes a restart on, and splits a line cut in the middle of a character", async () => {
    const lines: InlineLine[] = [];
    // "é" is two bytes in UTF-8; the cut falls between them.
    const bytes = new TextEncoder().encode('{"type":"text","text":"é"}\n{"type":"restart"}\n');
    const fetcher = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(bytes.slice(0, 24));
            c.enqueue(bytes.slice(24));
            c.close();
          },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await createApi(fetcher).askInline(ask, new AbortController().signal, (l) => lines.push(l));
    expect(lines).toEqual([{ type: "text", text: "é" }, { type: "restart" }]);
  });

  it("a last line cut short is a broken-off answer in our words, after the whole lines before it", async () => {
    const lines: InlineLine[] = [];
    const error = await streaming(['{"type":"text","text":"Th"}\n{"type":"te']).askInline(ask, new AbortController().signal, (l) => lines.push(l)).catch((e: unknown) => e);
    expect(lines).toEqual([{ type: "text", text: "Th" }]);
    expect(error).toBeInstanceOf(ApiError);
    expect([(error as ApiError).status, (error as ApiError).message]).toEqual([502, "the answer broke off: try again"]);
  });

  it("a connection lost mid-answer is a lost connection; aborting mid-answer stays an abort", async () => {
    const midway = (abortFirst: AbortController | null) =>
      (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(new TextEncoder().encode('{"type":"text","text":"Th"}\n'));
            },
            pull(c) {
              abortFirst?.abort();
              c.error(new TypeError("network error"));
            },
          }),
          { status: 200 },
        )) as unknown as typeof fetch;
    const lost = await createApi(midway(null)).askInline(ask, new AbortController().signal, () => {}).catch((e: unknown) => e);
    expect([(lost as ApiError).status, (lost as ApiError).message]).toEqual([0, "can't reach the server"]);
    const controller = new AbortController();
    const stopped = await createApi(midway(controller)).askInline(ask, controller.signal, () => {}).catch((e: unknown) => e);
    expect(stopped).not.toBeInstanceOf(ApiError);
  });

  it("an empty answer calls nothing", async () => {
    const lines: InlineLine[] = [];
    await streaming([]).askInline(ask, new AbortController().signal, (l) => lines.push(l));
    expect(lines).toEqual([]);
  });
});

const chat = { chatId: "chat_12345678", pageId: "p_1", messages: [{ role: "user" as const, text: "When is the launch?" }] };

describe("positive, chat (M6 PR 2c)", () => {
  it("streams a chat answer's lines, steps, pages read and proposals, to the chat route in the workspace", async () => {
    const seen: Seen[] = [];
    const lines: ChatLine[] = [];
    const proposal = { id: "pr_1", tool: "edit_page", input: { pageId: "p_1", place: "end", markdown: "x" }, preview: { page: { id: "p_1", title: "Doc" }, markdown: "x", removed: null } };
    const api = streaming([`{"type":"step","tool":"get_page"}\n{"type":"cite","pageId":"p_1","title":"Doc"}\n{"type":"proposal","proposal":${JSON.stringify(proposal)}}\n`, '{"type":"done","stop":"end"}'], seen);
    await api.askChat(chat, new AbortController().signal, (l) => lines.push(l));
    expect(lines.map((l) => l.type)).toEqual(["step", "cite", "proposal", "done"]);
    expect(seen[0]!.url).toBe("https://app.test/api/ai/chat");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual(chat);
    expect(headers(seen[0]!)[WORKSPACE_HEADER]).toBe("w_1");
    // What this app can show, which the server offers a model by (decision 0158).
    expect(headers(seen[0]!)["x-chat-shows"]).toBe("database, family");
    // Only when an earlier change stands, and beside the body: an earlier server refuses a field it doesn't know.
    expect(headers(seen[0]!)).not.toHaveProperty(STANDS_HEADER);
    await api.askChat({ ...chat, stands: true }, new AbortController().signal, () => {});
    expect([headers(seen[1]!)[STANDS_HEADER], JSON.parse(seen[1]!.init.body as string)]).toEqual(["yes", chat]);
    // The person's own day, which late in the evening or early in the morning isn't the server's (decision 0181).
    for (const [hour, zone] of [[23, "America/New_York"], [1, "Asia/Tokyo"]] as const) {
      vi.stubEnv("TZ", zone);
      vi.useFakeTimers({ now: new Date(2027, 0, 5, hour, 30), toFake: ["Date"] });
      try {
        await api.askChat(chat, new AbortController().signal, () => {});
        expect(new Date().toISOString().slice(0, 10)).not.toBe("2027-01-05");
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
      expect(headers(seen.at(-1)!)[TODAY_HEADER]).toBe("2027-01-05");
    }
    // How this browser writes numbers: the server, told so, writes one as a cell here does (decision 0169).
    const cost = { ...newProperty("p_cost", "Cost", "number"), format: "plain" } as Property;
    expect(styleNamed(headers(seen[0]!)[NUMBERS_HEADER])!.cell(5_628_000.5)).toBe(cellText(cost, 5_628_000.5, []));
  });

  it("applies a proposal and returns what it made", async () => {
    const seen: Seen[] = [];
    const api = server(200, { pageId: "p_new" }, seen);
    api.useWorkspace("w_1");
    expect(await api.applyChat({ chatId: "chat_12345678", tool: "create_page", input: { title: "x", markdown: "" }, idempotencyKey: "apply_12345678" })).toEqual({ pageId: "p_new" });
    expect([seen[0]!.url, seen[0]!.init.method]).toEqual(["https://app.test/api/ai/apply", "POST"]);
  });
});

describe("negative, chat", () => {
  it("a page that changed since the proposal is a 409 with its code", async () => {
    const api = server(409, { error: "the page changed since it was read; read it again", code: "changed" });
    api.useWorkspace("w_1");
    await expect(api.applyChat({ chatId: "chat_12345678", tool: "edit_page", input: {}, idempotencyKey: "apply_12345678" })).rejects.toMatchObject({ status: 409, code: "changed" });
  });

  it("a refusal before the answer starts is an ApiError with its code", async () => {
    const api = server(403, { error: "your Private pages aren't sent to the workspace's own AI unless you allow it", code: "private" });
    await expect(api.askChat(chat, new AbortController().signal, () => {})).rejects.toMatchObject({ status: 403, code: "private" });
  });
});

describe("edge cases, chat", () => {
  it("an answer cut short mid-line is broken off, after the lines before it", async () => {
    const lines: ChatLine[] = [];
    const error = await streaming(['{"type":"text","text":"So"}\n{"type":"pro']).askChat(chat, new AbortController().signal, (l) => lines.push(l)).catch((e: unknown) => e);
    expect(lines).toEqual([{ type: "text", text: "So" }]);
    expect((error as ApiError).status).toBe(502);
  });
});

/** A server that can be unplugged, answering the sign-out as Better Auth does, and storage for the pending note. */
/** `storage` null: none at all. */
function offlineWorld({ storage: given }: { storage?: Storage | null } = {}) {
  const storage = given === null ? undefined : (given ?? memoryStorage());
  const seen: string[] = [];
  const state = { reachable: true as boolean | number | "portal", signOutStatus: 200, startedAt: "2020-01-01T00:00:00.000Z", serverDate: null as string | null };
  const fetcher = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://app.test", "");
    seen.push(`${init.method} ${path}`);
    if (state.reachable === false) throw new TypeError("Failed to fetch");
    if (typeof state.reachable === "number") return new Response("Bad Gateway", { status: state.reachable });
    if (state.reachable === "portal") return new Response("<html>Sign in to the Wi-Fi</html>", { status: 200, headers: { "content-type": "text/html" } });
    if (path === "/api/account/sessions") return new Response(JSON.stringify({ sessions: [{ id: "s_old", current: false, startedAt: "2019-01-01T00:00:00.000Z" }, { id: "s_1", current: true, startedAt: state.startedAt }] }), { status: 200, headers: state.serverDate === null ? {} : { date: state.serverDate } });
    if (path === "/api/auth/sign-out") return new Response(state.signOutStatus === 200 ? '{"success":true}' : '{"message":"no"}', { status: state.signOutStatus });
    return new Response(JSON.stringify({ user: { id: "u_1" }, workspaces: [] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { api: createApi(fetcher, "https://app.test", storage), seen, state, storage };
}
function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as unknown as Storage;
}

describe("positive, signing out offline (M7 PR 6d)", () => {
  it("signs out on the server when it answers, and notes nothing", async () => {
    const { api, seen, storage } = offlineWorld();
    expect(await api.signOut()).toBe("done");
    expect(seen).toEqual(["POST /api/auth/sign-out"]);
    expect(storage!.getItem(SIGN_OUT_PENDING_KEY)).toBeNull();
    expect(api.signOutPending()).toBe(false);
  });

  it("notes a sign-out the server can't hear, and sends it before the next request that uses the session", async () => {
    const { api, seen, state, storage } = offlineWorld();
    state.reachable = false;
    expect(await api.signOut()).toBe("pending");
    expect(api.signOutPending()).toBe(true);
    expect(Date.parse(storage!.getItem(SIGN_OUT_PENDING_KEY)!)).not.toBeNaN();
    state.reachable = true;
    seen.length = 0;
    await api.account();
    expect(seen).toEqual(["GET /api/account/sessions", "POST /api/auth/sign-out", "GET /api/account"]);
    expect(api.signOutPending()).toBe(false);
  });

  it("sends a pending sign-out on its own when asked, and says none is left", async () => {
    const { api, seen, state } = offlineWorld();
    state.reachable = false;
    await api.signOut();
    state.reachable = true;
    seen.length = 0;
    expect(await api.finishSignOut()).toBe(true);
    expect(seen).toEqual(["GET /api/account/sessions", "POST /api/auth/sign-out"]);
    expect(await api.finishSignOut()).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it("counts a proxy's 502, 503 and 504, and a page that isn't the server's answer, as the server not reached", async () => {
    for (const reachable of [502, 503, 504, "portal"] as const) {
      const { api, state } = offlineWorld();
      state.reachable = reachable;
      expect(await api.signOut(), String(reachable)).toBe("pending");
      expect(api.signOutPending()).toBe(true);
    }
  });
});

describe("negative, signing out offline (M7 PR 6d)", () => {
  it("throws a sign-out the server refused, and notes nothing", async () => {
    const { api, state } = offlineWorld();
    state.signOutStatus = 500;
    await expect(api.signOut()).rejects.toMatchObject({ status: 500, message: "no" });
    expect(api.signOutPending()).toBe(false);
  });

  it("refuses a request as signed out, and a sign-in as unreachable, while the pending sign-out can't be sent", async () => {
    const { api, seen, state } = offlineWorld();
    state.reachable = false;
    await api.signOut();
    seen.length = 0;
    await expect(api.account()).rejects.toMatchObject({ status: 401, code: SIGN_OUT_PENDING_CODE });
    await expect(api.requestCode("ada@example.test")).rejects.toMatchObject({ status: 0 });
    await expect(api.googleUrl("workspace")).rejects.toMatchObject({ status: 0 });
    // Only the check and the sign-out were tried: nothing else went out with the session.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s === "GET /api/account/sessions")).toBe(true);
    expect(api.signOutPending()).toBe(true);
    expect(await api.finishSignOut()).toBe(false);
  });

  it("throws, rather than clear a device it can't come back to, when there's nowhere to keep the note", async () => {
    const none = offlineWorld({ storage: null });
    none.state.reachable = false;
    await expect(none.api.signOut()).rejects.toMatchObject({ status: 0, message: expect.stringContaining("can't keep a note") });
    const full = offlineWorld({
      storage: {
        getItem: () => null,
        setItem: () => {
          throw new DOMException("full", "QuotaExceededError");
        },
        removeItem: () => {},
      } as unknown as Storage,
    });
    full.state.reachable = false;
    await expect(full.api.signOut()).rejects.toMatchObject({ status: 0 });
    expect(full.api.signOutPending()).toBe(false);
  });

  it("keeps the note when the server answers the pending sign-out with an error", async () => {
    const { api, state } = offlineWorld();
    state.reachable = false;
    await api.signOut();
    state.reachable = true;
    state.signOutStatus = 500;
    await expect(api.account()).rejects.toMatchObject({ status: 401, code: SIGN_OUT_PENDING_CODE });
    expect(api.signOutPending()).toBe(true);
  });
});

describe("edge cases, signing out offline (M7 PR 6d)", () => {
  it("sends one sign-out for requests made together while one is pending", async () => {
    const { api, seen, state } = offlineWorld();
    state.reachable = false;
    await api.signOut();
    state.reachable = true;
    seen.length = 0;
    await Promise.all([api.account(), api.account(), api.signInMethods()]);
    expect(seen.filter((s) => s === "POST /api/auth/sign-out")).toHaveLength(1);
    expect(seen.filter((s) => s === "GET /api/account/sessions")).toHaveLength(1);
    expect(seen.slice(0, 2)).toEqual(["GET /api/account/sessions", "POST /api/auth/sign-out"]);
  });

  it("leaves alone a session that began after the sign-out was noted: a sign-in since, in another tab or back from Google", async () => {
    const { api, seen, state } = offlineWorld();
    state.reachable = false;
    await api.signOut();
    state.reachable = true;
    state.startedAt = new Date(Date.now() + NEWER_SESSION_MARGIN_MS + 5_000).toISOString();
    seen.length = 0;
    await api.account();
    expect(seen).toEqual(["GET /api/account/sessions", "GET /api/account"]);
    expect(api.signOutPending()).toBe(false);
  });

  it("ends a session that began within the margin of the note, or whose start can't be read: when unsure, it ends", async () => {
    for (const startedAt of [new Date(Date.now() + NEWER_SESSION_MARGIN_MS - 5_000).toISOString(), "not a time"]) {
      const { api, seen, state } = offlineWorld();
      state.reachable = false;
      await api.signOut();
      state.reachable = true;
      state.startedAt = startedAt;
      seen.length = 0;
      expect(await api.finishSignOut()).toBe(true);
      expect(seen, startedAt).toContain("POST /api/auth/sign-out");
    }
  });

  it("moves the note's time by how far this device's clock is from the server's", async () => {
    // The device's clock is 10 minutes slow: a session the server began 5 minutes after the note, by the device's
    // clock, began before it in fact, so it's the one being signed out of.
    const slow = offlineWorld();
    slow.state.reachable = false;
    await slow.api.signOut();
    slow.state.reachable = true;
    slow.state.startedAt = new Date(Date.now() + 5 * 60_000).toISOString();
    slow.state.serverDate = new Date(Date.now() + 10 * 60_000).toUTCString();
    slow.seen.length = 0;
    expect(await slow.api.finishSignOut()).toBe(true);
    expect(slow.seen).toContain("POST /api/auth/sign-out");
    // The device's clock is 10 minutes fast: a session begun 5 minutes before the note, by its clock, is newer.
    const fast = offlineWorld();
    fast.state.reachable = false;
    await fast.api.signOut();
    fast.state.reachable = true;
    fast.state.startedAt = new Date(Date.now() - 5 * 60_000).toISOString();
    fast.state.serverDate = new Date(Date.now() - 10 * 60_000).toUTCString();
    fast.seen.length = 0;
    expect(await fast.api.finishSignOut()).toBe(true);
    expect(fast.seen).not.toContain("POST /api/auth/sign-out");
  });

  it("makes uploads, files and imports wait on the same pending sign-out, and send nothing until it's sent", async () => {
    const real = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", real);
    onTestFinished(() => void vi.unstubAllGlobals());
    const { api, seen, state } = offlineWorld();
    state.reachable = false;
    await api.signOut();
    await expect(gatedFetch("/api/sync/upload", { method: "POST" })).rejects.toBeInstanceOf(TypeError);
    expect(real).not.toHaveBeenCalled();
    const sent = vi.fn();
    const off = api.onSignOutSent(sent);
    state.reachable = true;
    seen.length = 0;
    expect((await gatedFetch("/api/sync/upload", { method: "POST" })).status).toBe(200);
    expect(seen).toEqual(["GET /api/account/sessions", "POST /api/auth/sign-out"]);
    expect(real).toHaveBeenCalledTimes(1);
    expect(sent).toHaveBeenCalledTimes(1);
    off();
    // Nothing pending: it goes straight through, and the listener, once removed, hears nothing more.
    state.reachable = false;
    await api.signOut();
    state.reachable = true;
    await api.finishSignOut();
    expect(sent).toHaveBeenCalledTimes(1);
    await gatedFetch("/x");
    expect(real).toHaveBeenCalledTimes(2);
  });

  it("takes 401 to the pending sign-out as done: the session had ended already", async () => {
    const { api, state } = offlineWorld();
    state.reachable = false;
    await api.signOut();
    state.reachable = true;
    state.signOutStatus = 401;
    expect(await api.finishSignOut()).toBe(true);
    expect(api.signOutPending()).toBe(false);
    expect(await api.signOut()).toBe("done");
  });

  it("sends nothing extra when no sign-out is pending, or storage can't be read", async () => {
    const { api, seen } = offlineWorld();
    await api.account();
    expect(seen).toEqual(["GET /api/account"]);
    const blocked = offlineWorld({
      storage: {
        getItem: () => {
          throw new DOMException("blocked", "SecurityError");
        },
        setItem: () => {},
        removeItem: () => {},
      } as unknown as Storage,
    });
    await blocked.api.account();
    expect(blocked.seen).toEqual(["GET /api/account"]);
    expect(blocked.api.signOutPending()).toBe(false);
  });

  it("knows which statuses mean the server wasn't reached", () => {
    for (const status of [0, 502, 503, 504]) expect(unreachable(new ApiError(status, "x")), String(status)).toBe(true);
    for (const status of [400, 401, 403, 429, 500, 501]) expect(unreachable(new ApiError(status, "x")), String(status)).toBe(false);
    expect(unreachable(new Error("x"))).toBe(false);
  });
});

describe("a server that is away, with a proxy answering for it", () => {
  it("positive: is said to be out of reach, whatever the proxy sent", async () => {
    for (const status of [502, 503, 504]) for (const body of [undefined, {}, { error: 1 }, { error: "Service Unavailable", message: "Service Unavailable", statusCode: status }]) await expect(server(status, body).account()).rejects.toMatchObject({ status, message: SERVER_AWAY, code: null });
  });

  it("negative: our own reason for one of these is kept, and other failures aren't called this", async () => {
    await expect(server(503, { error: "exports aren't set up on this server" }).account()).rejects.toMatchObject({ message: "exports aren't set up on this server" });
    for (const status of [400, 500, 501, 505]) await expect(server(status, undefined).account()).rejects.toMatchObject({ message: `request failed (${status})` });
  });
});

import { describe, expect, it } from "vitest";
import { ApiError, createApi } from "./api.ts";

type Seen = { url: string; init: RequestInit };
function server(status: number, body: unknown, seen: Seen[] = []) {
  const fetcher = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return new Response(body === undefined ? "not json" : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return createApi(fetcher, "https://app.test");
}

describe("positive", () => {
  it("sends JSON with the session cookie and returns the payload", async () => {
    const seen: Seen[] = [];
    const api = server(200, { page: { id: "p_1" } }, seen);
    expect(await api.createPage({ title: "Hi" })).toEqual({ id: "p_1" });
    expect(seen[0]!.url).toBe("https://app.test/api/pages");
    expect(seen[0]!.init).toMatchObject({ method: "POST", credentials: "same-origin", body: '{"title":"Hi"}', headers: { "content-type": "application/json" } });
  });

  it("calls each endpoint with the right method and path", async () => {
    const seen: Seen[] = [];
    const api = server(200, { pages: [], ids: [], page: {}, token: "t", expiresAt: "x", signedOut: true, members: [] }, seen);
    await api.me();
    await api.acceptInvite("s", "Ada");
    expect(await api.syncToken()).toBe("t");
    await api.signOut();
    await api.members();
    await api.listPages();
    await api.listPages(true);
    await api.updatePage("p/1", { title: "x" });
    await api.trashPage("p_1");
    await api.restorePage("p_1");
    expect(seen.map((s) => `${s.init.method} ${s.url.replace("https://app.test", "")}`)).toEqual([
      "GET /api/me",
      "POST /api/invites/accept",
      "POST /api/session/token",
      "POST /api/sign-out",
      "GET /api/members",
      "GET /api/pages",
      "GET /api/pages?trashed=true",
      "PATCH /api/pages/p%2F1",
      "POST /api/pages/p_1/trash",
      "POST /api/pages/p_1/restore",
    ]);
    expect(seen[0]!.init.body).toBeUndefined();
  });
});

describe("negative", () => {
  it("turns an error response into an ApiError with the server's message and status", async () => {
    const error = await server(401, { error: "sign in first" }).me().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, message: "sign in first" });
  });

  it("reports an unreachable server as status 0", async () => {
    const api = createApi((async () => {
      throw new TypeError("network down");
    }) as unknown as typeof fetch);
    await expect(api.me()).rejects.toMatchObject({ status: 0, message: "can't reach the server" });
  });
});

describe("edge cases", () => {
  it("uses a generic message when an error body isn't JSON or has no message", async () => {
    await expect(server(502, undefined).me()).rejects.toMatchObject({ status: 502, message: "request failed (502)" });
    await expect(server(500, { error: 42 }).me()).rejects.toMatchObject({ message: "request failed (500)" });
  });

  it("uses the global fetch and a same-origin path by default", async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      return new Response('{"user":{},"workspace":{}}', { status: 200 });
    }) as unknown as typeof fetch;
    try {
      await createApi().me();
    } finally {
      globalThis.fetch = original;
    }
    expect(urls).toEqual(["/api/me"]);
  });
});

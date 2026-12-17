import { describe, expect, it } from "vitest";
import { LinkGone, linkOpener, linkTokens, LinkUnavailable, RENEW_BEFORE_MS, type OpenedLink } from "./session.ts";

/** The public page's calls to apps/server (M2 PR 12c): the link traded for sync tokens, with no cookies. */

const TOKEN = "A".repeat(43);
const opened = (over: Partial<OpenedLink> = {}): OpenedLink => ({ syncToken: "sync-1", pageId: "p_1", title: "Plans", expiresAt: "2026-12-09T12:15:00.000Z", ...over });
const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function recording(reply: () => Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return reply();
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("positive", () => {
  it("posts the token in the body, sends no cookies, and returns the sync token and page", async () => {
    const { calls, fetcher } = recording(async () => answer(200, opened()));
    expect(await linkOpener(fetcher, "https://x.test")(TOKEN)).toEqual(opened());
    expect(calls).toEqual([
      { url: "https://x.test/api/links/open", init: { method: "POST", credentials: "omit", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: TOKEN }) } },
    ]);
  });

  it("uses the first sync token until it nears its expiry, then asks again", async () => {
    let now = Date.parse("2026-12-09T12:00:00.000Z");
    const asked: string[] = [];
    const tokens = linkTokens(TOKEN, async (t) => (asked.push(t), opened({ syncToken: "sync-2", expiresAt: "2026-12-09T12:30:00.000Z" })), opened(), () => now);
    expect(await tokens()).toBe("sync-1");
    now = Date.parse("2026-12-09T12:15:00.000Z") - RENEW_BEFORE_MS - 1;
    expect(await tokens()).toBe("sync-1");
    expect(asked).toEqual([]);
    now += 1;
    expect(await tokens()).toBe("sync-2");
    expect(await tokens()).toBe("sync-2");
    expect(asked).toEqual([TOKEN]);
  });
});

describe("negative", () => {
  it("says a 404 means the link is gone, and anything else that it is unavailable", async () => {
    await expect(linkOpener(recording(async () => answer(404, { error: "link not found" })).fetcher)(TOKEN)).rejects.toBeInstanceOf(LinkGone);
    for (const [status, body] of [
      [429, { error: "too many" }],
      [500, "oops"],
      [200, { syncToken: "x" }],
      [200, null],
      [200, "not json"],
      [503, { syncToken: "s", pageId: "p", title: "t", expiresAt: "2026-12-09T12:00:00.000Z" }],
    ] as const) {
      const error = await linkOpener(recording(async () => answer(status, body)).fetcher)(TOKEN).catch((e: unknown) => e);
      expect(error, `${status} ${JSON.stringify(body)}`).toBeInstanceOf(LinkUnavailable);
      expect((error as LinkUnavailable).status).toBe(status);
    }
    const offline = await linkOpener(recording(() => Promise.reject(new TypeError("fetch failed"))).fetcher)(TOKEN).catch((e: unknown) => e);
    expect(offline).toBeInstanceOf(LinkUnavailable);
    expect((offline as LinkUnavailable).status).toBe(0);
  });

  it("gives an empty token once the link stops opening, and asks again next time", async () => {
    let gone = true;
    const tokens = linkTokens(TOKEN, async () => (gone ? Promise.reject(new LinkGone("x")) : opened({ syncToken: "back" })), null, () => 0);
    expect(await tokens()).toBe("");
    gone = false;
    expect(await tokens()).toBe("back");
  });
});

describe("edge cases", () => {
  it("asks the server again after a refusal, once for callers waiting at once, and keeps asking after a failed request (M7 PR 6f)", async () => {
    let asked = 0;
    let fail = false;
    const open = async () => {
      asked++;
      if (fail) throw new Error("offline");
      return opened({ syncToken: `n${asked}` });
    };
    const now = () => Date.parse("2026-12-09T12:00:00.000Z");
    const tokens = linkTokens(TOKEN, open, opened(), now);
    expect([await tokens(), await tokens()]).toEqual(["sync-1", "sync-1"]);
    expect(asked).toBe(0);
    tokens.refused();
    // Twenty attachments refused at once after a deploy make one request, not twenty.
    expect(await Promise.all(Array.from({ length: 20 }, () => tokens()))).toEqual(Array(20).fill("n1"));
    expect(asked).toBe(1);
    expect(await tokens()).toBe("n1");
    tokens.refused();
    fail = true;
    expect(await tokens()).toBe("");
    // The refused token isn't given again after the request failed: the next call asks again.
    fail = false;
    expect(await tokens()).toBe("n3");
    expect(asked).toBe(3);
  });

  it("asks at once without a first token, and when the held one has already lapsed or reads as no time", async () => {
    let asked = 0;
    const open = async () => (asked++, opened({ syncToken: `n${asked}`, expiresAt: "2026-12-09T12:15:00.000Z" }));
    expect(await linkTokens(TOKEN, open, null, () => 0)()).toBe("n1");
    expect(await linkTokens(TOKEN, open, opened({ expiresAt: "2026-12-09T11:00:00.000Z" }), () => Date.parse("2026-12-09T12:00:00.000Z"))()).toBe("n2");
    expect(await linkTokens(TOKEN, open, opened({ expiresAt: "not a time" }), () => 0)()).toBe("n3");
  });
});

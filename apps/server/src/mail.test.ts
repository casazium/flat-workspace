import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileTransport, MailError, memoryTransport, POSTMARK_URL, postmarkTransport, signInCode } from "./mail.ts";

const message = signInCode("ada@example.test", "12345678", 5);

/** A fetch that records its calls and answers with the given status. */
function fakeFetch(status = 200, body = "{}") {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("positive", () => {
  it("writes a code message with the code in the subject and text, and no link", () => {
    expect(message.subject).toBe("Your Decklepad sign-in code: 12345678");
    expect(message.text).toContain("Your Decklepad sign-in code is 12345678");
    expect(message.text).toContain("for 5 minutes.");
    expect(message.text).not.toMatch(/https?:/);
  });

  it("keeps messages in memory, and appends them to a file as JSON lines", async () => {
    const memory = memoryTransport();
    await memory.send(message);
    expect(memory.sent).toEqual([message]);
    const path = join(mkdtempSync(join(tmpdir(), "mail-")), "mail.log");
    const file = fileTransport(path);
    await file.send(message);
    await file.send({ ...message, to: "grace@example.test" });
    const lines = readFileSync(path, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as { to: string; at: string });
    expect(lines.map((l) => l.to)).toEqual(["ada@example.test", "grace@example.test"]);
    expect(Number.isNaN(Date.parse(lines[0]!.at))).toBe(false);
  });

  it("sends through Postmark's transactional stream with tracking off", async () => {
    const { calls, fetcher } = fakeFetch();
    await postmarkTransport({ token: "server-token", from: "Sign-in <signin@mail.example.test>", fetcher }).send(message);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(POSTMARK_URL);
    expect(calls[0]!.init.headers).toMatchObject({ "x-postmark-server-token": "server-token", "content-type": "application/json" });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      From: "Sign-in <signin@mail.example.test>",
      To: "ada@example.test",
      Subject: message.subject,
      TextBody: message.text,
      MessageStream: "outbound",
      TrackOpens: false,
      TrackLinks: "None",
    });
  });
});

describe("positive, notification email (M5 PR 3)", () => {
  it("sends HTML and headers when a message has them, on the stream it was made for", async () => {
    const { calls, fetcher } = fakeFetch();
    await postmarkTransport({ token: "t", from: "a@b.test", stream: "notifications", fetcher }).send({ to: "ada@example.test", subject: "s", text: "t", html: "<p>t</p>", headers: { "List-Unsubscribe": "<https://x.test>", "X-Two": "2" } });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      MessageStream: "notifications",
      TextBody: "t",
      HtmlBody: "<p>t</p>",
      Headers: [
        { Name: "List-Unsubscribe", Value: "<https://x.test>" },
        { Name: "X-Two", Value: "2" },
      ],
    });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("negative", () => {
  it("carries no code when the answer isn't Postmark's", async () => {
    for (const body of ["<html>bad gateway</html>", "null", '{"ErrorCode":"x"}']) {
      const error = (await postmarkTransport({ token: "t", from: "a@b.test", fetcher: fakeFetch(502, body).fetcher }).send(message).catch((e: unknown) => e)) as MailError;
      expect([error.status, error.code]).toEqual([502, null]);
    }
  });

  it("turns Postmark's refusals into errors that carry the status", async () => {
    for (const status of [401, 422, 500]) {
      const { fetcher } = fakeFetch(status, '{"ErrorCode":300,"Message":"Invalid email request"}');
      await expect(postmarkTransport({ token: "t", from: "a@b.test", fetcher }).send(message)).rejects.toThrow(new MailError(`Postmark answered ${status}: {"ErrorCode":300,"Message":"Invalid email request"}`, status, 300));
    }
  });

  it("passes on a network failure, and fails to write to a folder that doesn't exist", async () => {
    const fetcher = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    await expect(postmarkTransport({ token: "t", from: "a@b.test", fetcher }).send(message)).rejects.toThrow("fetch failed");
    await expect(fileTransport(join(tmpdir(), "no-such-folder-x9", "mail.log")).send(message)).rejects.toThrow();
  });
});

describe("edge cases", () => {
  it("cuts a long error body to 200 characters, and copes with one that can't be read", async () => {
    const { fetcher } = fakeFetch(500, "x".repeat(1000));
    await expect(postmarkTransport({ token: "t", from: "a@b.test", fetcher }).send(message)).rejects.toThrow(new MailError(`Postmark answered 500: ${"x".repeat(200)}`, 500));
    const broken = (async () => ({ ok: false, status: 503, text: () => Promise.reject(new Error("gone")) })) as unknown as typeof fetch;
    await expect(postmarkTransport({ token: "t", from: "a@b.test", fetcher: broken }).send(message)).rejects.toThrow(new MailError("Postmark answered 503: ", 503));
  });

  it("keeps Unicode addresses and codes as given", async () => {
    const memory = memoryTransport();
    await memory.send(signInCode("zoë@exämple.test", "00000000", 1));
    expect(memory.sent[0]).toMatchObject({ to: "zoë@exämple.test", subject: "Your Decklepad sign-in code: 00000000" });
    expect(memory.sent[0]!.text).toContain("for 1 minute.");
  });
});

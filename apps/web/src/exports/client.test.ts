import { describe, expect, it } from "vitest";
import { createExports, ExportError } from "./client.ts";

/** The export screen's client (decision 0120). */
type Sent = { method: string; url: string; headers: Record<string, string>; body: unknown; credentials: unknown };
function server(answer: () => Response | Error) {
  const sent: Sent[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    sent.push({ method: init.method!, url, headers: init.headers as Record<string, string>, body: init.body, credentials: init.credentials });
    const a = answer();
    if (a instanceof Error) throw a;
    return a;
  }) as unknown as typeof fetch;
  return { sent, fetcher };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("positive", () => {
  it("asks, lists and removes in the workspace in use, and gives the download's address", async () => {
    const { sent, fetcher } = server(() => json({ id: "x_1" }));
    const exports = createExports(fetcher, () => "w_1");
    expect(await exports.ask()).toEqual({ id: "x_1" });
    await exports.list();
    await exports.remove("x_1");
    expect(sent.map((s) => `${s.method} ${s.url} ${String(s.body)}`)).toEqual(["POST /api/exports {}", "GET /api/exports undefined", "DELETE /api/exports/x_1 undefined"]);
    expect(sent.every((s) => s.headers["x-workspace-id"] === "w_1" && s.credentials === "same-origin")).toBe(true);
    expect(sent.map((s) => s.headers["content-type"])).toEqual(["application/json", undefined, undefined]);
    expect(exports.href("x_1")).toBe("/api/exports/x_1/download");
  });
});

describe("negative", () => {
  it("gives the server's reason and status, or its status when it gives none", async () => {
    await expect(createExports(server(() => json({ error: "you can make 3 exports a day" }, 429)).fetcher).ask()).rejects.toMatchObject({ name: "ExportError", status: 429, message: "you can make 3 exports a day" });
    await expect(createExports(server(() => new Response("<html>", { status: 502 })).fetcher).ask()).rejects.toMatchObject({ status: 502, message: "the server answered 502" });
  });

  it("says the server can't be reached when it can't, or its answer was cut off", async () => {
    for (const answer of [() => new Error("offline"), () => new Response("{", { status: 200 })]) {
      const failed = await createExports(server(answer).fetcher).list().catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(ExportError);
      expect(failed).toMatchObject({ status: 0, message: "Can't reach the server." });
    }
  });
});

describe("edge cases", () => {
  it("names no workspace when none is chosen, and escapes an id", async () => {
    const { sent, fetcher } = server(() => json({}));
    const exports = createExports(fetcher);
    await exports.list();
    expect(sent[0]!.headers).toEqual({});
    expect(exports.href("a/../b")).toBe("/api/exports/a%2F..%2Fb/download");
  });
});

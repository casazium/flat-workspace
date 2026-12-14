import { describe, expect, it } from "vitest";
import { AiError, classify, fromStatus, retryAfter } from "./errors.ts";

const live = new AbortController().signal;
const never = (e: unknown): e is { status?: number } => {
  void e;
  return false;
};

describe("positive", () => {
  it("maps statuses to what the server does about them", () => {
    expect(fromStatus(401, undefined, "P").code).toBe("key");
    expect(fromStatus(403, undefined, "P").code).toBe("key");
    expect(fromStatus(429, new Headers({ "retry-after": "5" }), "P")).toMatchObject({ code: "busy", retryAfterS: 5 });
    expect(fromStatus(400, undefined, "P").code).toBe("rejected");
    expect(fromStatus(422, undefined, "P").code).toBe("rejected");
    expect(fromStatus(500, undefined, "P").code).toBe("unavailable");
    expect(fromStatus(529, undefined, "P").code).toBe("unavailable");
  });

  it("an API error is classified by its status", () => {
    const error = classify({ status: 401 }, live, "P", () => false, (e): e is { status?: number } => typeof e === "object" && e !== null && "status" in e);
    expect(error.code).toBe("key");
  });
});

describe("negative", () => {
  it("anything unknown is unavailable", () => {
    expect(classify(new Error("boom"), live, "P", () => false, never).code).toBe("unavailable");
    expect(classify("a string", live, "P", () => false, never).code).toBe("unavailable");
  });

  it("an SDK abort without our signal is the provider taking too long, not a cancel", () => {
    expect(classify(new Error("aborted"), live, "P", () => true, never).message).toContain("too long");
  });

  it("odd retry-after values are ignored", () => {
    expect(retryAfter(new Headers({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }))).toBeNull();
    expect(retryAfter(new Headers({ "retry-after": "-1" }))).toBeNull();
    expect(retryAfter(new Headers({ "retry-after": "1.5" }))).toBeNull();
    expect(retryAfter(undefined)).toBeNull();
  });
});

describe("edge cases", () => {
  it("our own abort is a cancel whatever was thrown", () => {
    const controller = new AbortController();
    controller.abort();
    expect(classify(new Error("x"), controller.signal, "P", () => false, never).code).toBe("cancelled");
  });

  it("an AiError passes through unchanged", () => {
    const original = new AiError("invalid", "tool call");
    expect(classify(original, live, "P", () => true, never)).toBe(original);
  });

  it("retry-after is capped at an hour, and 408 and 409 are worth another try", () => {
    expect(retryAfter(new Headers({ "retry-after": "999999" }))).toBe(3600);
    expect(retryAfter(new Headers({ "retry-after": " 0 " }))).toBe(0);
    expect(fromStatus(408, undefined, "P").code).toBe("unavailable");
    expect(fromStatus(409, undefined, "P").code).toBe("unavailable");
    expect(fromStatus(undefined, undefined, "P").message).toContain("couldn't be reached");
  });
});

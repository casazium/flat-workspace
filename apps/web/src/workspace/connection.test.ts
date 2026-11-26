import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { syncConnector, syncUrl } from "./connection.ts";

describe("positive", () => {
  it("uses the configured sync address when there is one", () => {
    expect(syncUrl({ VITE_SYNC_URL: "wss://sync.staging.test" }, { protocol: "https:", host: "app.staging.test" })).toBe("wss://sync.staging.test");
  });

  it("opens a page as connecting, and closes it", () => {
    const { connect, destroy } = syncConnector("ws://127.0.0.1:9", async () => "t");
    const doc = new Y.Doc();
    const page = connect("p_1", doc);
    expect(page.status).toBe("connecting");
    page.close();
    expect(page.status).toBe("closed");
    destroy();
  });
});

describe("negative", () => {
  it("doesn't use an empty configured address", () => {
    expect(syncUrl({ VITE_SYNC_URL: "" }, { protocol: "http:", host: "localhost:4320" })).toBe("ws://localhost:4320/sync");
  });
});

describe("edge cases", () => {
  it("uses a secure socket on the page's own origin for an https page, port included", () => {
    expect(syncUrl({}, { protocol: "https:", host: "app.test" })).toBe("wss://app.test/sync");
    expect(syncUrl({}, { protocol: "http:", host: "localhost:4320" })).toBe("ws://localhost:4320/sync");
  });
});

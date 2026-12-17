import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { noticingRefusals, syncConnector, syncUrl, type Connect, type PageConnection } from "./connection.ts";
import type { PageStatus } from "@workspace/sync/client";

/** A page connection whose status the test moves, calling listeners in the order they were added, as PageHandle does. */
function fakePages() {
  const pages: Array<PageConnection & { move: (status: PageStatus) => void }> = [];
  const connect: Connect = () => {
    const listeners = new Set<() => void>();
    const page = {
      status: "connecting" as PageStatus,
      saved: true,
      readOnly: false,
      unsent: false,
      onChange: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
      close: () => {},
      move: (status: PageStatus) => {
        page.status = status;
        for (const l of [...listeners]) l();
      },
    };
    pages.push(page);
    return page;
  };
  return { pages, connect };
}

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

describe("positive, refusals (M7 PR 6f)", () => {
  it("hears of a page refused for its token before the page's own listener reopens it", () => {
    const { pages, connect } = fakePages();
    const order: string[] = [];
    const page = noticingRefusals(connect, () => order.push("refused"))("p_1", new Y.Doc());
    page.onChange(() => order.push(`page saw ${page.status}`));
    pages[0]!.move("open");
    pages[0]!.move("expired");
    expect(order).toEqual(["page saw open", "refused", "page saw expired"]);
  });

  it("passes a token source's refused on to the socket's pages", () => {
    const { pages, connect: open } = fakePages();
    let refused = 0;
    let destroyed = false;
    const tokens = Object.assign(async () => "t", { refused: () => void refused++ });
    const { connect, destroy } = syncConnector("ws://unused", tokens, { open: (pageId, _token, doc) => open(pageId, doc), destroy: () => void (destroyed = true) });
    connect("p_1", new Y.Doc());
    pages[0]!.move("expired");
    expect(refused).toBe(1);
    destroy();
    expect(destroyed).toBe(true);
  });

  it("needs no refused from a token source", () => {
    const refused: string[] = [];
    const tokens = Object.assign(async () => "t", { refused: () => void refused.push("r") });
    const { connect, destroy } = syncConnector("ws://127.0.0.1:9", tokens);
    const page = connect("p_1", new Y.Doc());
    expect(page.status).toBe("connecting");
    page.close();
    expect(refused).toEqual([]);
    destroy();
  });
});

describe("negative", () => {
  it("doesn't call a refusal for any other way a page stops", () => {
    const { pages, connect } = fakePages();
    let refused = 0;
    noticingRefusals(connect, () => refused++)("p_1", new Y.Doc());
    for (const status of ["open", "rejected", "too-large", "revoked", "denied", "blocked", "access-changed", "closed"] as const) pages[0]!.move(status);
    expect(refused).toBe(0);
  });

  it("doesn't use an empty configured address", () => {
    expect(syncUrl({ VITE_SYNC_URL: "" }, { protocol: "http:", host: "localhost:4320" })).toBe("ws://localhost:4320/sync");
  });
});

describe("edge cases", () => {
  it("calls a refusal once per refusal, though listeners hear of it again, and again for a later one", () => {
    const { pages, connect } = fakePages();
    let refused = 0;
    noticingRefusals(connect, () => refused++)("p_1", new Y.Doc());
    pages[0]!.move("expired");
    pages[0]!.move("expired");
    expect(refused).toBe(1);
    pages[0]!.move("connecting");
    pages[0]!.move("expired");
    expect(refused).toBe(2);
  });

  it("uses a secure socket on the page's own origin for an https page, port included", () => {
    expect(syncUrl({}, { protocol: "https:", host: "app.test" })).toBe("wss://app.test/sync");
    expect(syncUrl({}, { protocol: "http:", host: "localhost:4320" })).toBe("ws://localhost:4320/sync");
  });
});

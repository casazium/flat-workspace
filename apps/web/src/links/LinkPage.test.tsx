// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { STATE_LABEL } from "../workspace/PageEditor.tsx";
import { fakeConnector } from "../workspace/testing.ts";
import { GONE_TEXT, LINK_LABELS, LinkPage, UNAVAILABLE_TEXT, type LinkServices } from "./LinkPage.tsx";
import { LinkGone, LinkUnavailable, type LinkTokens, type OpenedLink } from "./session.ts";

/** A read-only link's public page (M2 PR 12c), over a fake server and fake page connections. */
afterEach(cleanup);

const TOKEN = "T".repeat(43);
const OPENED: OpenedLink = { syncToken: "sync-1", pageId: "p_top", title: "Plans", expiresAt: new Date(Date.now() + 15 * 60_000).toISOString() };

function setup(answers: Array<OpenedLink | Error> = [OPENED]) {
  const fake = fakeConnector();
  const asked: string[] = [];
  const sockets: Array<{ tokens: () => Promise<string>; destroyed: boolean }> = [];
  const titles: string[] = [];
  const services: LinkServices = {
    open: async (token) => {
      asked.push(token);
      const next = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
    connector: (tokens) => {
      const socket = { tokens, destroyed: false };
      sockets.push(socket);
      return { connect: fake.connect, destroy: () => void (socket.destroyed = true) };
    },
  };
  const view = render(<LinkPage token={TOKEN} {...services} setTitle={(t) => titles.push(t)} />);
  return { ...fake, asked, sockets, titles, view };
}
/** The page's heading is drawn before its editor opens the page, so wait for both before acting on the connection. */
const opened = async (t: { made: unknown[] }, title: string) => {
  await screen.findByRole("heading", { name: title });
  await waitFor(() => expect(t.made).toHaveLength(1));
};
const status = () => screen.getByRole("status");
const withPageLink = (doc: Y.Doc, pageId: string) =>
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_p" }, content: [{ type: "text", text: "See" }] }, { type: "pageLink", attrs: { id: "b_l", pageId } }] })));

describe("positive", () => {
  it("opens the link, names the page, and shows it view only once apps/sync has it", async () => {
    const t = setup();
    expect(status().textContent).toBe("Opening the link…");
    await opened(t, "Plans");
    expect(t.asked).toEqual([TOKEN]);
    // The tab title is set by an effect, which may run just after the heading is drawn.
    await waitFor(() => expect(t.titles).toEqual(["Plans"]));
    expect(t.made.map((c) => c.pageId)).toEqual(["p_top"]);
    expect(status().textContent).toBe(STATE_LABEL.connecting);
    t.made[0]!.readOnly = true;
    act(() => t.made[0]!.set("open", true));
    expect(status().textContent).toBe(LINK_LABELS["view-only"]);
    expect(document.querySelector(".ProseMirror")!.getAttribute("contenteditable")).toBe("false");
  });

  it("starts its socket with the sync token it was given, without asking the server again", async () => {
    const t = setup();
    await screen.findByRole("heading", { name: "Plans" });
    expect(await t.sockets[0]!.tokens()).toBe("sync-1");
    expect(t.asked).toEqual([TOKEN]);
  });

  it("opens a page linked from the linked page in place, and goes back to it", async () => {
    const t = setup();
    await opened(t, "Plans");
    withPageLink(t.made[0]!.doc, "p_child");
    act(() => t.made[0]!.set("open", true));
    fireEvent.click(document.querySelector("a.page-link")!);
    expect(t.made.at(-1)!.pageId).toBe("p_child");
    expect(t.made[0]!.closed).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Back to Plans" }));
    expect(t.made.at(-1)!.pageId).toBe("p_top");
    expect(screen.queryByRole("button", { name: "Back to Plans" })).toBeNull();
  });
});

describe("negative", () => {
  it("says a link that doesn't open doesn't work, and opens no socket", async () => {
    const t = setup([new LinkGone("link not found")]);
    expect((await screen.findByRole("alert")).textContent).toBe(GONE_TEXT);
    expect(screen.getByRole("heading", { name: "Link not available" })).toBeTruthy();
    expect(t.sockets).toEqual([]);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("offers to try again when the server can't be reached, and opens once it can", async () => {
    const t = setup([new LinkUnavailable(0, "offline"), OPENED]);
    expect((await screen.findByRole("alert")).textContent).toBe(UNAVAILABLE_TEXT);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("heading", { name: "Plans" });
    expect(t.asked).toEqual([TOKEN, TOKEN]);
  });

  it("shows the link as gone when apps/sync closes the linked page for lost access, and closes its socket", async () => {
    const t = setup();
    await opened(t, "Plans");
    act(() => t.made[0]!.set("open", true));
    act(() => t.made[0]!.set("revoked"));
    expect((await screen.findByRole("alert")).textContent).toBe(GONE_TEXT);
    expect(t.sockets[0]!.destroyed).toBe(true);
    // Its title goes from the browser's tab too (decision 0131).
    await waitFor(() => expect(t.titles).toEqual(["Plans", "Link not available"]));
  });
});

describe("edge cases", () => {
  it("names the page and then the app in the browser's own tab", async () => {
    render(<LinkPage token={TOKEN} open={async () => OPENED} connector={() => ({ connect: fakeConnector().connect, destroy: () => {} })} />);
    await waitFor(() => expect(document.title).toBe("Plans · Decklepad"));
  });

  it("keeps its socket's token across connects, and asks the server once a connection is refused, as after a deploy (M7 PR 6f)", async () => {
    const t = setup([OPENED, { ...OPENED, syncToken: "sync-2" }]);
    await opened(t, "Plans");
    const tokens = t.sockets[0]!.tokens as LinkTokens;
    expect([await tokens(), await tokens()]).toEqual(["sync-1", "sync-1"]);
    expect(t.asked).toEqual([TOKEN]);
    tokens.refused();
    expect([await tokens(), await tokens()]).toEqual(["sync-2", "sync-2"]);
    expect(t.asked).toEqual([TOKEN, TOKEN]);
  });

  it("says a page under the linked one that doesn't open doesn't, and keeps the way back", async () => {
    const t = setup();
    await opened(t, "Plans");
    withPageLink(t.made[0]!.doc, "p_elsewhere");
    act(() => t.made[0]!.set("open", true));
    fireEvent.click(document.querySelector("a.page-link")!);
    act(() => t.made.at(-1)!.set("revoked"));
    expect(status().textContent).toBe(LINK_LABELS["no-access"]);
    expect(screen.getByRole("button", { name: "Back to Plans" })).toBeTruthy();
  });

  it("names an untitled page Untitled, and a link back to the linked page itself stays on it", async () => {
    const t = setup([{ ...OPENED, title: "  " }]);
    await opened(t, "Untitled");
    // The tab title is set by an effect, which may run just after the heading is drawn.
    await waitFor(() => expect(t.titles).toEqual(["Untitled"]));
    withPageLink(t.made[0]!.doc, "p_top");
    act(() => t.made[0]!.set("open", true));
    const before = t.made.length;
    fireEvent.click(document.querySelector("a.page-link")!);
    expect(t.made.length).toBe(before);
    expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
  });

  it("says the link stopped working when every reopen fails, and closes its socket when it goes", async () => {
    const t = setup();
    await opened(t, "Plans");
    for (let i = 0; i < 4; i++) act(() => t.made.at(-1)!.set("expired"));
    expect(status().textContent).toBe(LINK_LABELS["signed-out"]);
    t.view.unmount();
    await waitFor(() => expect(t.sockets[0]!.destroyed).toBe(true));
  });

  it("ignores an answer that comes after the page has gone", async () => {
    let release: (o: OpenedLink) => void = () => {};
    const sockets: unknown[] = [];
    const view = render(
      <LinkPage token={TOKEN} open={() => new Promise((r) => (release = r))} connector={(tokens) => (sockets.push(tokens), { connect: fakeConnector().connect, destroy: () => {} })} setTitle={() => {}} />,
    );
    view.unmount();
    await act(async () => release(OPENED));
    expect(sockets).toEqual([]);
  });
});

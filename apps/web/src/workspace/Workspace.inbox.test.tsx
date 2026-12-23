// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type { FakeRows } from "../rows/testing.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * The inbox in the workspace (M5 PR 2): the sidebar's count, the list, opening a notification at its thread or block,
 * marking read, and the warning that someone mentioned isn't told.
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });
const BODY = { type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "First" }] }, { type: "paragraph", attrs: { id: "b_2" }, content: [{ type: "text", text: "Second" }] }] };

async function setup(path = "/inbox", account: Account = as("member"), wanted: string | null = null) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" }), page({ id: "p_b", title: "Beta" })], account);
  const connector = fakeConnector();
  const visited: string[] = [];
  const view = (at: string) => {
    const [pathname, hash] = at.split("#");
    return <Workspace api={api} connect={connector.connect} rows={rows} path={pathname!} hash={hash === undefined ? "" : `#${hash}`} navigate={(p) => visited.push(p)} wanted={wanted} />;
  };
  const rendered = render(view(path));
  await waitFor(() => expect(rows.made).toHaveLength(1));
  const device = rows.latest();
  act(() =>
    device.batch(() => {
      for (const [id, name, role] of [["u_b", "Ben", "member"], ["u_g", "Gus", "guest"]] as const) {
        device.put("workspace_member", { id: `${id}:w_1`, workspace_id: "w_1", user_id: id, role });
        device.put("profile", { id, name });
      }
    }),
  );
  return { api, device, visited, connector, go: (at: string) => rendered.rerender(view(at)) };
}
const note = (device: FakeRows, over: Record<string, string | null> & { id: string }) =>
  act(() => device.put("notification", { workspace_id: "w_1", page_id: "p_a", kind: "mention", thread_id: null, block_id: "b_2", actor_id: "u_b", excerpt: "Hello @Ada", created_at: "2026-12-12T10:00:00Z", read_at: null, ...over }));
const thread = (device: FakeRows, resolved: string | null = null) =>
  act(() =>
    device.batch(() => {
      device.put("comment_thread", { id: "t_1", page_id: "p_a", workspace_id: "w_1", block_id: "b_2", anchor_start: null, anchor_end: null, quote: "Second", resolved_at: resolved, created_by: "u_b", created_at: "2026-12-12T10:00:00Z" });
      device.put("comment", { id: "c_1", thread_id: "t_1", page_id: "p_a", workspace_id: "w_1", author_id: "u_b", body: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Why?" }] }] }), created_at: "2026-12-12T10:00:00Z" });
    }),
  );
/** The server's copy of the open page arrives. */
async function bodyArrives(connector: ReturnType<typeof fakeConnector>) {
  await waitFor(() => expect(connector.made).toHaveLength(1));
  const c = connector.made[0]!;
  act(() => {
    Y.applyUpdate(c.doc, encodeDoc(jsonToYDoc(BODY)));
    c.set("open", true);
  });
}
const link = () => screen.getByRole("link", { name: /^Inbox/ });

describe("positive", () => {
  it("counts what is unread in the sidebar, and lists notifications by page, newest first", async () => {
    const { device } = await setup();
    note(device, { id: "n_1", created_at: "2026-12-12T08:00:00Z", read_at: "2026-12-12T09:00:00Z" });
    note(device, { id: "n_2", page_id: "p_b", kind: "new_thread", thread_id: "t", created_at: "2026-12-12T09:00:00Z", excerpt: "" });
    note(device, { id: "n_3", kind: "reply", thread_id: "t", actor_id: null });
    await waitFor(() => expect(link().textContent).toBe("Inbox2 unread"));
    const inbox = within(screen.getByRole("region", { name: "Inbox" }));
    expect(inbox.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Alpha", "Beta"]);
    const items = inbox.getAllByRole("listitem").map((li) => li.textContent!);
    expect(items[0]).toMatch(/^Unread: Someone replied in a thread you're in .*Hello @AdaMark read$/);
    expect(items[1]).toMatch(/^Ben mentioned you in the page .*Mark unread$/);
    expect(items[2]).toMatch(/^Unread: Ben commented on a page you made /);
  });

  it("opens one at its block or thread, and marks it read", async () => {
    const { device, visited } = await setup();
    note(device, { id: "n_1" });
    note(device, { id: "n_2", kind: "reply", thread_id: "t_1", excerpt: "Threaded" });
    note(device, { id: "n_3", block_id: null, excerpt: "Nowhere", read_at: "2026-12-12T09:00:00Z" });
    for (const text of ["Hello @Ada", "Threaded", "Nowhere"]) fireEvent.click(await screen.findByText(text));
    expect(visited).toEqual(["/p/p_a#block=b_2", "/p/p_a#thread=t_1", "/p/p_a"]);
    await waitFor(() => expect(device.queue.map((q) => q.id)).toEqual(["n_1", "n_2"]));
    await waitFor(() => expect(link().textContent).toBe("Inbox"));
  });

  it("marks one read, unread again, and all read", async () => {
    const { device } = await setup();
    note(device, { id: "n_1" });
    note(device, { id: "n_2" });
    fireEvent.click((await screen.findAllByRole("button", { name: "Mark read" }))[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Mark unread" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Mark read" })).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Mark all read" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Mark all read" })).toBeNull());
    expect(device.queue).toHaveLength(4);
  });

  it("scrolls to a notification's block once the page's text arrives", async () => {
    const scrolled: string[] = [];
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) {
      scrolled.push(this.textContent!);
    });
    const { connector } = await setup("/p/p_a#block=b_2");
    await bodyArrives(connector);
    await waitFor(() => expect(scrolled).toEqual(["Second"]));
    act(() => void connector.made[0]!.doc.getXmlFragment("body").push([Object.assign(new Y.XmlElement("paragraph"))]));
    expect(scrolled).toEqual(["Second"]);
  });

  it("opens a notification's thread, showing the resolved ones if it is resolved", async () => {
    const { device, connector } = await setup("/p/p_a#thread=t_1");
    thread(device, "2026-12-12T11:00:00Z");
    await bodyArrives(connector);
    const card = await screen.findByRole("listitem", { name: "Thread on “Second”" });
    await waitFor(() => expect(card.className).toContain("active"));
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
    // The reader can hide them again.
    fireEvent.click(screen.getByRole("checkbox"));
    expect(screen.queryByText("Why?")).toBeNull();
  });

  it("says who isn't told inside the comment sheet on a phone, where the comment was written (M1b PR 5)", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation(() => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
    const { device, connector } = await setup("/p/p_a");
    thread(device);
    await bodyArrives(connector);
    fireEvent.click(screen.getByRole("button", { name: "Comments, 1 open" }));
    const sheet = document.getElementById("page-sheet")!;
    fireEvent.click(await within(sheet).findByRole("button", { name: "Reply" }));
    const box = within(sheet).getByLabelText("Reply") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "@gu", selectionStart: 3, selectionEnd: 3 } });
    fireEvent.click(await screen.findByRole("option", { name: "Gus" }));
    fireEvent.submit(box.closest("form")!);
    const told = await screen.findByRole("status", { name: "People who aren't told" });
    expect(sheet.contains(told)).toBe(true);
    expect(screen.getAllByRole("status", { name: "People who aren't told" })).toHaveLength(1);
    // With the sheet closed, it's said on the page, as for a mention typed in the page itself.
    fireEvent.click(within(sheet).getByRole("button", { name: "Close" }));
    const onPage = screen.getByRole("status", { name: "People who aren't told" });
    expect(sheet.contains(onPage)).toBe(false);
    expect(onPage.textContent).toContain("Gus can't see this page");
  });

  it("says when someone a comment mentions isn't told, until the page is shared with them", async () => {
    const { device, connector } = await setup("/p/p_a");
    thread(device);
    await bodyArrives(connector);
    // The page opened with an open thread, so its comments are beside it.
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    const box = screen.getByLabelText("Reply") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "@gu", selectionStart: 3, selectionEnd: 3 } });
    fireEvent.click(await screen.findByRole("option", { name: "Gus" }));
    expect(screen.queryByText(/can't see this page/)).toBeNull();
    fireEvent.submit(box.closest("form")!);
    expect((await screen.findByRole("status", { name: "People who aren't told" })).textContent).toContain("Gus can't see this page");
    fireEvent.click(within(screen.getByRole("status", { name: "People who aren't told" })).getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("dialog", { name: "Share “Alpha”" })).toBeTruthy();
    act(() => device.put("page_share", { id: "u_g:p_a", page_id: "p_a", user_id: "u_g", level: "view" }));
    await waitFor(() => expect(screen.queryByRole("status", { name: "People who aren't told" })).toBeNull());
  });
});

describe("positive, email (M5 PR 3)", () => {
  const box = () => screen.getByRole("checkbox", { name: /Email me/ }) as HTMLInputElement;
  it("shows email as on, and turns it off and on", async () => {
    const { device } = await setup();
    await waitFor(() => expect(box().checked).toBe(true));
    fireEvent.click(box());
    await waitFor(() => expect(box().checked).toBe(false));
    fireEvent.click(box());
    await waitFor(() => expect(box().checked).toBe(true));
    expect(device.queue).toEqual([{ op: "PUT", table: "notification_setting", id: "u_1:w_1" }, { op: "PATCH", table: "notification_setting", id: "u_1:w_1" }]);
    // Stopped from an email, on the server.
    act(() => device.put("notification_setting", { id: "u_1:w_1", workspace_id: "w_1", email: 0 }));
    await waitFor(() => expect(box().checked).toBe(false));
  });

  it("offers Slack only where the workspace is connected to it, and turns it off apart from email (M5 PR 5)", async () => {
    const { device } = await setup();
    const slack = () => screen.queryByRole("checkbox", { name: /Message me in Slack/ }) as HTMLInputElement | null;
    await waitFor(() => expect(box().checked).toBe(true));
    expect(slack()).toBeNull();
    act(() => device.put("workspace", { id: "w_1", name: "Studio", links_enabled: 1, slack_team: "Acme" }));
    await waitFor(() => expect(slack()?.checked).toBe(true));
    expect(slack()!.closest("label")!.textContent).toContain("in Acme");
    fireEvent.click(slack()!);
    await waitFor(() => expect(slack()!.checked).toBe(false));
    expect(box().checked).toBe(true);
    expect(device.queue).toEqual([{ op: "PUT", table: "notification_setting", id: "u_1:w_1" }]);
    // Disconnected by an admin.
    act(() => device.put("workspace", { id: "w_1", name: "Studio", links_enabled: 1, slack_team: null }));
    await waitFor(() => expect(slack()).toBeNull());
  });

  it("marks read what was told about the thread or block an email's link opens, and nothing else", async () => {
    const { device, go } = await setup("/p/p_a#thread=t_1");
    note(device, { id: "n_thread", kind: "reply", thread_id: "t_1" });
    note(device, { id: "n_same_block", kind: "reply", thread_id: "t_2" });
    note(device, { id: "n_block" });
    note(device, { id: "n_other_page", page_id: "p_b", kind: "reply", thread_id: "t_1" });
    await waitFor(() => expect(device.queue.map((q) => q.id)).toEqual(["n_thread"]));
    go("/p/p_a#block=b_2");
    await waitFor(() => expect(device.queue.map((q) => q.id)).toEqual(["n_thread", "n_block"]));
    go("/p/p_a");
    await waitFor(() => expect(link().textContent).toBe("Inbox2 unread"));
    expect(device.queue).toHaveLength(2);
  });

  it("opens the workspace the link is in, if they're in it, rather than the first", async () => {
    const two: Account = { ...as("member"), workspaces: [{ id: "w_1", name: "Studio", role: "member" }, { id: "w_2", name: "Lab", role: "member" }] };
    expect((await setup("/inbox", two, "w_2")).api.workspace()).toBe("w_2");
    cleanup();
    expect((await setup("/inbox", two, "w_gone")).api.workspace()).toBe("w_1");
  });
});

describe("negative", () => {
  it("leaves unread what arrives after the page was opened there, which they may not have seen", async () => {
    const { device } = await setup("/p/p_a#thread=t_1");
    note(device, { id: "n_later", kind: "reply", thread_id: "t_1", created_at: new Date(Date.now() + 60_000).toISOString() });
    note(device, { id: "n_before", kind: "reply", thread_id: "t_1" });
    await waitFor(() => expect(device.queue.map((q) => q.id)).toEqual(["n_before"]));
    await waitFor(() => expect(link().textContent).toBe("Inbox1 unread"));
  });

  it("leaves unread what becomes unread again while the page is open there: a reply edited to mention them", async () => {
    const { device, go } = await setup("/p/p_a#thread=t_1");
    note(device, { id: "n_read", kind: "reply", thread_id: "t_1", read_at: "2026-12-12T10:05:00Z" });
    note(device, { id: "n_new", kind: "reply", thread_id: "t_1" });
    await waitFor(() => expect(device.queue.map((q) => q.id)).toEqual(["n_new"]));
    for (const id of ["n_read", "n_new"]) note(device, { id, kind: "comment_mention", thread_id: "t_1" });
    await waitFor(() => expect(link().textContent).toBe("Inbox2 unread"));
    expect(device.queue).toHaveLength(1);
    // Coming back to the thread reads them.
    go("/p/p_b");
    go("/p/p_a#thread=t_1");
    await waitFor(() => expect(link().textContent).toBe("Inbox"));
  });

  it("counts from when each place was opened, not from when the app was", async () => {
    const { device, go } = await setup("/p/p_b");
    const told = Date.now() + 5;
    note(device, { id: "n_1", kind: "reply", thread_id: "t_1", created_at: new Date(told).toISOString() });
    await waitFor(() => expect(Date.now()).toBeGreaterThan(told + 5));
    go("/p/p_a#thread=t_1");
    await waitFor(() => expect(device.queue.map((q) => q.id)).toEqual(["n_1"]));
  });

  it("shows an empty inbox, and no count, with nothing to read or another workspace's only", async () => {
    const { device } = await setup();
    note(device, { id: "n_1", workspace_id: "w_2" });
    expect(await screen.findByText(/Nothing here yet/)).toBeTruthy();
    expect(link().textContent).toBe("Inbox");
    expect(screen.queryByRole("button", { name: "Mark all read" })).toBeNull();
  });

  it("drops a notification whose access is lost, while the inbox is open", async () => {
    const { device } = await setup();
    note(device, { id: "n_1" });
    await screen.findByText("Hello @Ada");
    act(() => device.remove("notification", "n_1"));
    await waitFor(() => expect(screen.queryByText("Hello @Ada")).toBeNull());
  });

  it("opens the page as usual when the thread or block is gone", async () => {
    const { connector, go } = await setup("/p/p_a#thread=gone");
    await bodyArrives(connector);
    expect(await screen.findByText(/^No comments yet/)).toBeTruthy();
    go("/p/p_a#block=gone");
    await waitFor(() => expect(document.querySelector(".editor")!.textContent).toContain("Second"));
  });
});

describe("edge cases", () => {
  it("says when the count is over 99, and names a person with no name Someone", async () => {
    const { device } = await setup();
    act(() => {
      device.batch(() => {
        device.put("profile", { id: "u_b", name: "" });
        for (let i = 0; i < 100; i++) device.put("notification", { id: `n_${i}`, workspace_id: "w_1", page_id: "p_a", kind: "mention", actor_id: "u_b", excerpt: `e${i}`, created_at: "bad date" });
      });
    });
    await waitFor(() => expect(link().textContent).toBe("Inbox99+ unread"));
    expect(screen.getAllByText("Someone")).toHaveLength(100);
  });

  it("gives a guest their inbox, and no warning about people whose access they can't know", async () => {
    const { device } = await setup("/inbox", as("guest"));
    note(device, { id: "n_1" });
    expect(await screen.findByText("Hello @Ada")).toBeTruthy();
  });
});

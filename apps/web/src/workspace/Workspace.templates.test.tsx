// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offered, pickNow } from "../ui/testing.ts";
import type { LocalServices } from "../offline/local.ts";
import { memoryLocal } from "../offline/testing.ts";
import { ApiError, type Account, type Page } from "./api.ts";
import { localDay } from "./TemplatePicker.tsx";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { ARRIVAL_MS, Workspace } from "./Workspace.tsx";
/** Chooses the place at `index` in a "Put it in" list, as a person picking it would. */
const choosePlace = (select: HTMLElement, index: number) => fireEvent.change(select, { target: { value: (select.querySelectorAll("option")[index] as HTMLOptionElement).value } });


/** Templates in the workspace (M1b PR 4): the picker beside New page, the empty workspace, and opening the copy. */
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const GUEST: Account = { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "guest" }] };
const PAGES = () => [page({ id: "p_a", title: "Alpha", sortKey: "a1" }), page({ id: "p_d", title: "Data", sortKey: "a2", kind: "database" })];

function setup({ path = "/", pages = PAGES(), account = ACCOUNT, offline = false, local }: { path?: string; pages?: Page[]; account?: Account; offline?: boolean; local?: LocalServices } = {}) {
  const { api, rows } = fakeWorld(pages, account);
  if (offline) api.account = () => Promise.reject(new ApiError(0, "can't reach the server"));
  const visited: string[] = [];
  const { connect } = fakeConnector();
  // The address is a state, as in the app: a place can be gone to while something is being drawn.
  function World() {
    const [at, setAt] = useState(path);
    return (
      <Workspace
        api={api}
        connect={connect}
        rows={rows}
        path={at}
        navigate={(p) => {
          visited.push(p);
          setAt(p);
        }}
        {...(local === undefined ? {} : { local })}
      />
    );
  }
  render(<World />);
  return { api, rows, visited };
}
const picker = () => within(screen.getByRole("dialog", { name: "Start a page" }));
/**
 * Opens the picker from the sidebar. The button can show a moment before the workspace's first effects run, and one
 * of them closes the picker as a new workspace opens, so a click in that moment is clicked again (a person is slower).
 */
async function openPicker() {
  await waitFor(() => {
    if (screen.queryByRole("dialog", { name: "Start a page" }) === null) pickNow("From a template");
    expect(screen.getByRole("dialog", { name: "Start a page" })).toBeTruthy();
  });
}
const pick = (name: string) => fireEvent.click(picker().getByRole("button", { name: new RegExp(`^${name}`) }));

describe("positive", () => {
  it("copies a template through the server, opens the copy, and says Opening… until it arrives", async () => {
    const s = setup();
    await openPicker();
    pick("Meeting notes");
    await waitFor(() => expect(s.visited.at(-1)).toMatch(/^\/p\/p_copy_/));
    const call = s.api.calls.find((c) => c.startsWith("copy "))!;
    const [, template, destination, today, requestId] = call.split(" ");
    expect([template, destination, today]).toEqual(["meeting-notes", "top", localDay()]);
    expect(requestId).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(screen.queryByRole("dialog", { name: "Start a page" })).toBeNull();
    expect(await screen.findByText("Opening…")).toBeTruthy();
    const id = `p_copy_${requestId}`;
    act(() => s.rows.latest().put("page", { id, workspace_id: "w_1", scope: "workspace", kind: "page", title: "Meeting notes", sort_key: "a3", trashed_at: null }));
    await waitFor(() => expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Meeting notes"));
  });

  it("offers the open page as a place, and the copy goes inside it", async () => {
    const s = setup({ path: "/p/p_a" });
    await screen.findByLabelText("Page title");
    await openPicker();
    const places = picker().getByRole("combobox", { name: /Put it in/ });
    expect([...places.querySelectorAll("option")].map((o) => o.textContent)).toEqual(["The workspace", "Private (only you)", "Inside “Alpha”"]);
    choosePlace(places, 2);
    pick("Team handbook");
    await waitFor(() => expect(s.api.calls.some((c) => c.startsWith("copy team-handbook page p_a "))).toBe(true));
  });

  it("makes a blank page from the picker on the device, in Private when asked", async () => {
    const s = setup();
    await openPicker();
    choosePlace(picker().getByRole("combobox", { name: /Put it in/ }), 1);
    pick("Blank page");
    await waitFor(() => expect(s.visited.at(-1)).toMatch(/^\/p\//));
    expect(s.api.calls.filter((c) => c.startsWith("copy "))).toEqual([]);
    const id = decodeURIComponent(s.visited.at(-1)!.slice("/p/".length));
    expect(s.rows.latest().queue.map((q) => `${q.op} ${q.id}`)).toContain(`PUT ${id}`);
    const inPrivate = within(screen.getByRole("region", { name: "Private" }));
    await waitFor(() => expect(inPrivate.getAllByRole("link").map((a) => a.getAttribute("href"))).toContain(`/p/${id}`));
    expect(screen.queryByRole("dialog", { name: "Start a page" })).toBeNull();
  });

  it("shows an empty workspace's members the templates first, a blank page among them", async () => {
    const s = setup({ pages: [] });
    expect(await screen.findByText("No pages yet.")).toBeTruthy();
    const list = within(screen.getByRole("region", { name: "Start a page" }));
    expect(list.getByRole("button", { name: /^Blank page/ })).toBeTruthy();
    fireEvent.click(list.getByRole("button", { name: /^Content calendar/ }));
    await waitFor(() => expect(s.api.calls.some((c) => c.startsWith("copy content-calendar top "))).toBe(true));
  });
});

describe("negative", () => {
  it("offers guests no templates, in the sidebar or in an empty workspace", async () => {
    setup({ account: GUEST, pages: [] });
    expect((await screen.findAllByText(/Nothing in this workspace is shared with you yet/)).length).toBeGreaterThan(0);
    expect(offered("From a template")).toBe(false);
    expect(screen.queryByRole("region", { name: "Start a page" })).toBeNull();
  });

  it("offers no template while the workspace is opened offline, and says why", async () => {
    // Opened once online, so the device knows who signed in; then opened again with the server out of reach.
    const local = memoryLocal();
    setup({ local });
    await screen.findByRole("link", { name: "Alpha" });
    cleanup();
    setup({ offline: true, local });
    await screen.findByText("Offline: showing the pages saved on this device.");
    await openPicker();
    expect((picker().getByRole("button", { name: /^Meeting notes/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(picker().getByRole("note").textContent).toContain("Templates need a connection");
  });

  it("says the copy isn't there if it never arrives", async () => {
    const s = setup();
    await openPicker();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    pick("Task board");
    expect(await screen.findByText("Opening…")).toBeTruthy();
    const missing = () => screen.queryByText(/This page isn't in the workspace/);
    expect(missing()).toBeNull();
    // More than once: "Opening…" can be on the screen a moment before the wait it stands for has begun.
    for (let n = 0; n < 5 && missing() === null; n++) await act(() => vi.advanceTimersByTimeAsync(ARRIVAL_MS + 1));
    expect(missing()).not.toBeNull();
    expect(s.visited.at(-1)).toMatch(/^\/p\/p_copy_/);
  });

  it("doesn't offer to put a copy inside a database", async () => {
    setup({ path: "/p/p_d" });
    await openPicker();
    expect([...picker().getByRole("combobox", { name: /Put it in/ }).querySelectorAll("option")].map((o) => o.textContent)).toEqual(["The workspace", "Private (only you)"]);
  });
});

describe("edge cases", () => {
  it("closes the picker when another page is opened, and with Cancel", async () => {
    setup();
    await openPicker();
    fireEvent.click(picker().getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Start a page" })).toBeNull();
    await openPicker();
    fireEvent.click(screen.getByRole("link", { name: "Alpha" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Start a page" })).toBeNull());
  });

  it("keeps an empty workspace's picker, and its Try again, when a copy whose answer was lost arrives", async () => {
    const s = setup({ pages: [] });
    await screen.findByText("No pages yet.");
    s.api.copyTemplate = () => Promise.reject(new ApiError(0, "can't reach the server"));
    fireEvent.click(within(screen.getByRole("region", { name: "Start a page" })).getByRole("button", { name: /^Decision log/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("Decision log wasn't copied.");
    // The server did make it: it arrives through sync, so the workspace isn't empty any more.
    act(() => s.rows.latest().put("page", { id: "p_made", workspace_id: "w_1", scope: "workspace", kind: "database", title: "Decision log", sort_key: "a0", trashed_at: null }));
    await screen.findByRole("link", { name: "Decision log" });
    expect(screen.queryByText("No pages yet.")).toBeNull();
    const start = within(screen.getByRole("region", { name: "Start a page" }));
    expect(start.getByRole("button", { name: "Try again" })).toBeTruthy();
    // Opening a page puts it away.
    fireEvent.click(screen.getByRole("link", { name: "Decision log" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Start a page" })).toBeNull());
  });

  it("retries from the dialog with the empty workspace's request id, after its copy arrived", async () => {
    const s = setup({ pages: [] });
    await screen.findByText("No pages yet.");
    const copyTemplate = s.api.copyTemplate.bind(s.api);
    s.api.copyTemplate = () => Promise.reject(new ApiError(0, "can't reach the server"));
    fireEvent.click(within(screen.getByRole("region", { name: "Start a page" })).getByRole("button", { name: /^Decision log/ }));
    await screen.findByRole("alert");
    act(() => s.rows.latest().put("page", { id: "p_other", workspace_id: "w_1", scope: "workspace", kind: "page", title: "Someone's page", sort_key: "a0", trashed_at: null }));
    await screen.findByRole("link", { name: "Someone's page" });
    s.api.copyTemplate = copyTemplate;
    await openPicker();
    pick("Decision log");
    await waitFor(() => expect(s.api.calls.filter((c) => c.startsWith("copy "))).toHaveLength(1));
    const first = s.visited.at(-1)!;
    expect(first).toMatch(/^\/p\/p_copy_/);
    // The fake answers with the request id: the same id the empty workspace's picker sent.
    const sent = s.api.calls.find((c) => c.startsWith("copy "))!.split(" ").at(-1)!;
    expect(first).toBe(`/p/p_copy_${sent}`);
  });

  it("forgets Opening… once the copy has arrived, so a copy deleted later is not found", async () => {
    const s = setup();
    await openPicker();
    pick("Meeting notes");
    await screen.findByText("Opening…");
    const id = decodeURIComponent(s.visited.at(-1)!.slice("/p/".length));
    act(() => s.rows.latest().put("page", { id, workspace_id: "w_1", scope: "workspace", kind: "page", title: "Meeting notes", sort_key: "a3", trashed_at: null }));
    await waitFor(() => expect((screen.getByLabelText("Page title") as HTMLInputElement).value).toBe("Meeting notes"));
    act(() => s.rows.latest().remove("page", id));
    expect(await screen.findByText(/This page isn't in the workspace/)).toBeTruthy();
  });

  it("shows the picker once in an empty workspace when it's opened from the sidebar too", async () => {
    setup({ pages: [] });
    await screen.findByText("No pages yet.");
    await openPicker();
    expect(screen.getAllByRole("heading", { name: "Start a page" })).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "Start a page" })).toBeTruthy();
  });
});

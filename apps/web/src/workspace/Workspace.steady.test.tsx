// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeRows } from "../rows/testing.ts";
import { ApiError, type Account, type AiStatus } from "./api.ts";
import { fakeConnector, fakeWorld, page, ACCOUNT } from "./testing.ts";
import { LIST_WAIT_MS, Workspace } from "./Workspace.tsx";

/** The page list doesn't move under a press as a workspace opens: Chat and Favorites stand over "New" and the pages. */
// How long the list waits is passed by the tests, so a slow machine can't.
let waits: Array<() => void> = [];
const waitedLong = () => act(async () => waits.splice(0).forEach((done) => done()));
beforeEach(() => {
  localStorage.clear();
  waits = [];
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((done: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== LIST_WAIT_MS) return real(done, ms, ...rest);
    waits.push(done);
    return 0;
  }) as typeof setTimeout);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ON: AiStatus = { available: true, reason: null, where: null, privateAsked: false, privateAllowed: false, mcpEnabled: false };
type Answer = { give: (status: AiStatus) => Promise<void>; refuse: (status: number) => Promise<void> };
async function setup(role: Account["workspaces"][number]["role"] = "member") {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }, { id: "w_2", name: "Lab", role }] });
  const asked: Answer[] = [];
  api.aiStatus = () =>
    new Promise((resolve, reject) => {
      asked.push({ give: (status) => act(async () => resolve(status)), refuse: (status) => act(async () => reject(new ApiError(status, "no"))) });
    });
  render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/p/p_a" navigate={() => {}} />);
  await waitFor(() => expect(rows.made).toHaveLength(1));
  // The rows have been read once the page is drawn from them.
  await screen.findByLabelText("Page title");
  return { asked, device: rows.latest() as FakeRows };
}
const list = () => screen.getByRole("navigation", { name: "Pages" });
const inList = (name: string) => within(list()).queryByRole("button", { name });
const press = (type: string) => act(() => void inList("New")!.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true })));

describe("positive", () => {
  it("draws New and the pages with the Chat row that stands over them, not before it", async () => {
    const { asked } = await setup();
    expect(inList("New")).toBeNull();
    expect(within(list()).queryByRole("link", { name: "Alpha" })).toBeNull();
    // What nothing can move is there.
    expect(within(list()).getByRole("link", { name: "Inbox" })).toBeTruthy();
    await asked[0]!.give(ON);
    expect(inList("Chat")).not.toBeNull();
    expect(inList("New")).not.toBeNull();
    expect(within(list()).getByRole("link", { name: "Alpha" })).toBeTruthy();
  });

  it("holds a favorite that arrives while New is pressed until its menu has opened", async () => {
    const { asked, device } = await setup();
    await asked[0]!.give(ON);
    press("pointerdown");
    act(() => device.put("favorite", { id: "u_1:p_a", user_id: "u_1", workspace_id: "w_1", page_id: "p_a", sort_key: "a" }));
    await act(async () => await new Promise((done) => setTimeout(done, 20)));
    expect(screen.queryByRole("heading", { name: /Favorites/ })).toBeNull();
    press("pointerup");
    fireEvent.click(inList("New")!);
    expect(screen.getByRole("menu")).toBeTruthy();
    expect(await screen.findByRole("heading", { name: /Favorites/ })).toBeTruthy();
    expect(screen.getByRole("menu")).toBeTruthy();
  });
});

describe("negative", () => {
  it("draws the list without Chat where the server has none, or can't say", async () => {
    for (const status of [404, 503, 0]) {
      const { asked } = await setup();
      await asked[0]!.refuse(status);
      expect(inList("New"), String(status)).not.toBeNull();
      expect(inList("Chat"), String(status)).toBeNull();
      cleanup();
    }
  });

  it("waits for no answer for a guest, who has no Chat", async () => {
    const { asked } = await setup("guest");
    expect(asked).toHaveLength(0);
    expect(within(list()).getByRole("heading", { name: "Shared with you" })).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("waits only so long for a slow server", async () => {
    const { asked } = await setup();
    expect(inList("New")).toBeNull();
    await waitedLong();
    expect(inList("New")).not.toBeNull();
    expect(inList("Chat")).toBeNull();
    await asked[0]!.give(ON);
    expect(inList("Chat")).not.toBeNull();
    expect(inList("New")).not.toBeNull();
  });

  it("waits again for a workspace come back to, which it had waited too long for before", async () => {
    const { asked } = await setup();
    await waitedLong();
    expect(inList("New")).not.toBeNull();
    const to = async (name: string) => {
      fireEvent.click(document.querySelector(".workspace-menu")!);
      await act(async () => void fireEvent.click(screen.getByRole("menuitemradio", { name })));
    };
    await to("Lab");
    expect(inList("New")).toBeNull();
    await asked[1]!.give(ON);
    await waitFor(() => expect(inList("New")).not.toBeNull());
    await to("Studio");
    await act(async () => await new Promise((done) => setTimeout(done, 20)));
    expect(inList("New")).toBeNull();
    await asked[2]!.give(ON);
    expect(inList("New")).not.toBeNull();
    expect(within(list()).getByRole("link", { name: "Alpha" })).toBeTruthy();
  });

  it("doesn't come while something else in the list is pressed", async () => {
    const { asked } = await setup();
    const trash = within(list()).getByRole("link", { name: "Trash" });
    const send = (type: string) => act(() => void trash.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true })));
    send("pointerdown");
    await asked[0]!.give(ON);
    expect(inList("New")).toBeNull();
    expect(inList("Chat")).toBeNull();
    send("pointercancel");
    expect(inList("New")).not.toBeNull();
    expect(inList("Chat")).not.toBeNull();
  });

  it("keeps the list when it asks about AI again", async () => {
    const { asked } = await setup();
    await asked[0]!.give(ON);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(asked).toHaveLength(2);
    expect(inList("New")).not.toBeNull();
    await asked[1]!.refuse(404);
    expect(inList("Chat")).toBeNull();
    expect(inList("New")).not.toBeNull();
  });
});

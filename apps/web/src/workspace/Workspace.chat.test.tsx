// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, AiStatus, ChatLine, ChatRequest } from "./api.ts";
import type { FakeRows } from "../rows/testing.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { AI_PATH, PLAN_PATH } from "./settings.ts";
import { Workspace } from "./Workspace.tsx";

/** Chat in the workspace (M6 PR 2c): the Chat button, the panel beside the page or over it on a phone, and AI notices. */
let narrow = false;
beforeEach(() => {
  narrow = false;
  vi.spyOn(window, "matchMedia").mockImplementation(
    (query: string) =>
      ({
        media: query,
        get matches() {
          return query === "(max-width: 720px)" ? narrow : false;
        },
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });
const ON: AiStatus = { available: true, reason: null, where: "Answers by Claude, through Studio's managed AI", privateAsked: false, privateAllowed: false, mcpEnabled: false };

async function setup(account: Account, path: string, status: AiStatus = ON, answered: () => Promise<void> = async () => {}) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  let statusGiven = 0;
  api.aiStatus = async () => {
    statusGiven++;
    return status;
  };
  const asked: ChatRequest[] = [];
  api.askChat = async (request: ChatRequest, _signal: AbortSignal, onLine: (line: ChatLine) => void) => {
    asked.push(request);
    onLine({ type: "cite", pageId: "p_a", title: "Alpha" });
    onLine({ type: "text", text: "Alpha is the plan." });
    await answered();
    onLine({ type: "done", stop: "end" });
  };
  const connector = fakeConnector();
  const visited: string[] = [];
  render(<Workspace api={api} connect={connector.connect} rows={rows} path={path} navigate={(p) => visited.push(p)} />);
  await waitFor(() => expect(rows.made).toHaveLength(1));
  return { asked, visited, device: rows.latest() as FakeRows, statusGiven: () => statusGiven };
}
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
const chatButton = () => within(sidebar()).queryByRole("button", { name: "Chat" });

describe("positive", () => {
  it("opens chat beside the open page, asks with it, and opens a page it cites", async () => {
    const { asked, visited } = await setup(as("member"), "/p/p_a");
    await waitFor(() => expect(chatButton()).not.toBeNull());
    fireEvent.click(chatButton()!);
    expect(chatButton()!.getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("complementary", { name: "Chat" });
    expect(document.querySelector(".workspace")!.classList.contains("with-chat")).toBe(true);
    fireEvent.change(within(panel).getByLabelText("Message"), { target: { value: "What's Alpha?" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Send" }));
    await within(panel).findByText("Alpha is the plan.");
    expect(asked[0]!.pageId).toBe("p_a");
    fireEvent.click(within(panel).getByRole("link", { name: "Alpha" }));
    expect(visited).toEqual(["/p/p_a"]);
    fireEvent.click(within(panel).getByRole("button", { name: "Close chat" }));
    expect(screen.queryByRole("complementary", { name: "Chat" })).toBeNull();
    // The focus goes back to what opened it.
    await waitFor(() => expect(document.activeElement).toBe(chatButton()));
    // Opened again, the conversation is still there.
    fireEvent.click(chatButton()!);
    expect(within(screen.getByRole("complementary", { name: "Chat" })).getByText("Alpha is the plan.")).toBeTruthy();
  });

  it("opens the AI screen from a notice about the month's limit", async () => {
    const { device, visited } = await setup(as("owner"), "/inbox");
    act(() => device.put("notification", { id: "n_ai", workspace_id: "w_1", page_id: null, kind: "ai_limit", thread_id: null, block_id: null, actor_id: null, excerpt: "100", created_at: "2026-12-12T10:00:00Z", read_at: null }));
    const item = await screen.findByText(/AI use reached this month's limit/);
    expect(screen.getByRole("region", { name: "AI" })).toBeTruthy();
    fireEvent.click(item.closest("button")!);
    expect(visited).toEqual([AI_PATH]);
  });

  it("lists a notice about the plan apart from AI's, and opens the plan screen from it (M7 PR 1)", async () => {
    const { device, visited } = await setup(as("owner"), "/inbox");
    act(() => device.put("notification", { id: "n_ai", workspace_id: "w_1", page_id: null, kind: "ai_limit", thread_id: null, block_id: null, actor_id: null, excerpt: "80", created_at: "2026-12-12T10:00:00Z", read_at: null }));
    act(() => device.put("notification", { id: "n_plan", workspace_id: "w_1", page_id: null, kind: "plan", thread_id: null, block_id: null, actor_id: null, excerpt: "history:2027-04-10:7", created_at: "2026-12-12T11:00:00Z", read_at: null }));
    const item = await screen.findByText(/Page history older than 7 days will be deleted on April 10, 2027/);
    expect(within(screen.getByRole("region", { name: "Plan" })).getAllByRole("listitem")).toHaveLength(1);
    expect(within(screen.getByRole("region", { name: "AI" })).getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(item.closest("button")!);
    expect(visited).toEqual([PLAN_PATH]);
  });
});

describe("negative", () => {
  it("offers no chat to a guest, or where AI isn't available", async () => {
    await setup(as("guest"), "/");
    await screen.findByRole("navigation", { name: "Pages" });
    expect(chatButton()).toBeNull();
    cleanup();
    const { statusGiven } = await setup(as("member"), "/", { ...ON, available: false, reason: "off" });
    // Once the status has arrived and been shown: no button before it would prove nothing.
    await waitFor(() => expect(statusGiven()).toBeGreaterThan(0));
    await act(async () => {});
    expect(chatButton()).toBeNull();
  });
});

describe("edge cases", () => {
  it("is a sheet over the page on a phone, which is out of reach behind it, and asks with no page from the list", async () => {
    narrow = true;
    const { asked } = await setup(as("member"), "/");
    await waitFor(() => expect(chatButton()).not.toBeNull());
    fireEvent.click(chatButton()!);
    const sheet = screen.getByRole("dialog", { name: "Chat" });
    expect(document.querySelector("main")!.hasAttribute("inert")).toBe(true);
    expect(document.querySelector(".workspace")!.classList.contains("with-chat")).toBe(false);
    fireEvent.change(within(sheet).getByLabelText("Message"), { target: { value: "Hi" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Send" }));
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(asked[0]!.pageId).toBeNull();
    // Closed, the page is in reach again, and the focus is on the way back to the page list.
    fireEvent.click(within(sheet).getByRole("button", { name: "Close chat" }));
    expect(document.querySelector("main")!.hasAttribute("inert")).toBe(false);
    await waitFor(() => expect((document.activeElement as HTMLElement).classList.contains("drawer-button")).toBe(true));
  });
});

/** With the panel closed, what opens it shows that an answer is being written (decision 0148). */
describe("chat working while it is closed", () => {
  async function asking() {
    let finish: () => void = () => {};
    await setup(as("member"), "/p/p_a", ON, () => new Promise<void>((resolve) => (finish = resolve)));
    await waitFor(() => expect(sidebar().querySelector(".chat-button")).not.toBeNull());
    fireEvent.click(sidebar().querySelector(".chat-button")!);
    const panel = () => document.querySelector(".chat-panel") as HTMLElement;
    fireEvent.change(within(panel()).getByLabelText("Message"), { target: { value: "Hi" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Send" }));
    return { finish: async () => act(async () => finish()), close: () => fireEvent.click(within(panel()).getByRole("button", { name: "Close chat" })) };
  }
  const button = () => sidebar().querySelector(".chat-button")!;

  it("positive: shows on the Chat button until the answer is finished", async () => {
    const t = await asking();
    t.close();
    expect(button().querySelector(".working-dots")).not.toBeNull();
    expect(button().textContent).toBe("Chat (working on an answer)");
    await t.finish();
    expect(button().querySelector(".working-dots")).toBeNull();
    expect(button().textContent).toBe("Chat");
  });

  it("negative: not while the panel is open, which shows it itself, nor when it is opened again", async () => {
    const t = await asking();
    expect(button().querySelector(".working-dots")).toBeNull();
    t.close();
    fireEvent.click(button());
    expect(button().querySelector(".working-dots")).toBeNull();
    expect(document.querySelector(".chat-panel .chat-working")).not.toBeNull();
    await t.finish();
  });

  it("edge case: on a phone, shows on the button to the page list, which the Chat button is behind", async () => {
    narrow = true;
    const t = await asking();
    const pages = () => document.querySelector(".drawer-button")!;
    expect(pages().querySelector(".working-dots")).toBeNull();
    t.close();
    expect(pages().querySelector(".working-dots")).not.toBeNull();
    expect(pages().getAttribute("aria-label")).toBe("Pages, chat is working on an answer");
    await t.finish();
    expect(pages().querySelector(".working-dots")).toBeNull();
    expect(pages().getAttribute("aria-label")).toBe("Pages");
  });
});

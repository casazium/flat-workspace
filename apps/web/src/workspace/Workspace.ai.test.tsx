// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { mountEditor } from "@workspace/editor/tiptap";
import { Profiler } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickNow, settingsLink, settingsListed } from "../ui/testing.ts";
import { ApiError, type Account, type AiSettings, type AiStatus } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { AI_PATH, SETTINGS_PATH } from "./settings.ts";
import { sameStatus, Workspace } from "./Workspace.tsx";

/** AI in the workspace (M6 PR 1): the AI screen for owners and admins, and inline assist on pages people can edit. */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });
const ON: AiStatus = { available: true, reason: null, where: "Answers by Claude, through Studio's managed AI", privateAsked: false, privateAllowed: false, mcpEnabled: false };
const SETTINGS: AiSettings = {
  aiEnabled: true,
  mcpEnabled: false,
  mode: "managed",
  model: "claude-opus-5-5",
  keyHint: null,
  endpointUrl: null,
  keyBroken: false,
  monthlyCapMicros: null,
  personCapMicros: null,
  serverCapMicros: 10_000_000,
  billed: false,
  paymentFailing: false,
  paidDefaultMicros: 50_000_000,
  paidMaxMicros: 500_000_000,
  managedAvailable: true,
  managedOnPlan: true,
  ownKeysAvailable: false,
  claudeModels: ["claude-opus-5-5"],
  month: { month: "2026-12-01", spentMicros: 0, reservedMicros: 0, requests: 0, byPerson: [], byFeature: [] },
};

function setup(account: Account, path: string, status: AiStatus | Error = ON, edit: ReadonlySet<string> = new Set()) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], account, { edit });
  let asked = 0;
  let current = status;
  api.aiStatus = async () => {
    asked++;
    if (current instanceof Error) throw current;
    // A new object each time, as the server's answers are.
    return { ...current };
  };
  api.aiSettings = async () => SETTINGS;
  const connector = fakeConnector();
  const visited: string[] = [];
  // Each time the workspace, or anything in it, is drawn again.
  let commits = 0;
  const view = (at: string) => (
    <Profiler id="workspace" onRender={() => void commits++}>
      <Workspace api={api} connect={connector.connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />
    </Profiler>
  );
  const rendered = render(view(path));
  return { api, connector, visited, asked: () => asked, commits: () => commits, unmount: () => rendered.unmount(), go: (at: string) => rendered.rerender(view(at)), answer: (next: AiStatus | Error) => (current = next) };
}
const choice = () => screen.queryByRole<HTMLInputElement>("checkbox", { name: "Allow AI on my Private pages" });
/** A workspace whose admins chose where requests go. */
const OWN: AiStatus = { ...ON, where: "Answers by a model your admins chose, at llm.example.com", privateAsked: true };
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
const aiLink = () => settingsLink("AI");
/** Opens the page's editor, and selects its first word with the page focused. */
async function editorReady(connector: ReturnType<typeof fakeConnector>) {
  await waitFor(() => expect(connector.made).toHaveLength(1));
  act(() => connector.made[0]!.set("open", true));
  await waitFor(() => expect(document.querySelector(".editor .ProseMirror")).not.toBeNull());
  const editor = (document.querySelector(".editor .ProseMirror") as unknown as { editor: ReturnType<typeof mountEditor> }).editor;
  act(() => {
    editor.commands.insertContent("Hello world");
    editor.commands.setTextSelection({ from: 1, to: 6 });
    editor.emit("focus", { editor, event: new FocusEvent("focus"), transaction: editor.state.tr });
  });
  return editor;
}

describe("positive", () => {
  it("lists AI in Settings for owners and admins, and opens it", async () => {
    const { visited, go } = setup(as("admin"), SETTINGS_PATH);
    await waitFor(() => expect(aiLink()).not.toBeNull());
    fireEvent.click(aiLink()!);
    expect(visited).toEqual([AI_PATH]);
    go(AI_PATH);
    await screen.findByText(/Where AI runs/);
    expect(aiLink()!.getAttribute("aria-current")).toBe("page");
  });

  it("offers Ask AI on a page a member can edit, and asks again for the status on leaving the AI screen", async () => {
    const { connector, asked, go } = setup(as("owner"), "/p/p_a");
    await editorReady(connector);
    const toolbar = await screen.findByRole("toolbar", { name: "Selected text" });
    expect(within(toolbar).getByRole("button", { name: "Ask AI" })).toBeTruthy();
    const before = asked();
    go(AI_PATH);
    await screen.findByText(/Where AI runs/);
    go("/p/p_a");
    await waitFor(() => expect(asked()).toBeGreaterThanOrEqual(before + 2));
  });

  it("opens the comments beside the page for the toolbar's Comment, with the box on the chosen words (decision 0131)", async () => {
    const { connector } = setup(as("member"), "/p/p_a");
    await editorReady(connector);
    const toolbar = await screen.findByRole("toolbar", { name: "Selected text" });
    const beside = document.getElementById("page-sheet")!;
    expect(beside.hidden).toBe(true);
    fireEvent.click(within(toolbar).getByRole("button", { name: "Comment" }));
    expect(await within(beside).findByLabelText("New comment on “Hello”")).toBeTruthy();
    expect(beside.hidden).toBe(false);
  });

  it("lets members, owners and admins each take back AI on their Private pages (decision 0177)", async () => {
    for (const role of ["member", "admin", "owner"] as const) {
      const { api, answer, asked } = setup(as(role), AI_PATH, { ...OWN, privateAllowed: true });
      const saved: boolean[] = [];
      api.setAiPrivate = async (allowed) => {
        saved.push(allowed);
        answer({ ...OWN, privateAllowed: allowed });
      };
      await waitFor(() => expect(choice()?.checked).toBe(true));
      const before = asked();
      fireEvent.click(choice()!);
      await waitFor(() => expect(choice()!.getAttribute("aria-busy")).toBe("false"));
      expect([saved, choice()!.checked, asked()]).toEqual([[false], false, before + 1]);
      if (role !== "member") {
        // Under the settings, which are the workspace's.
        expect(screen.getByText(/Where AI runs/).compareDocumentPosition(choice()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      cleanup();
    }
  });
});

describe("negative", () => {
  it("has nothing of the workspace's AI for members, no screen for guests, and never asks for a guest's status", async () => {
    setup(as("member"), AI_PATH);
    await screen.findByText(/The workspace's owners and admins manage it\./);
    expect(settingsListed()).toEqual(["General", "AI", "Import", "Export", "Connected AI tools"]);
    expect(screen.queryByText(/Where AI runs/)).toBeNull();
    expect(choice()).toBeNull();
    cleanup();
    setup(as("guest"), AI_PATH);
    await screen.findByText("Guests don't have AI.");
    expect(settingsListed()).not.toContain("AI");
    cleanup();
    const guest = setup(as("guest"), "/p/p_a", ON, new Set(["p_a"]));
    await editorReady(guest.connector);
    // The toolbar is there, for commenting, without Ask AI.
    const toolbar = await screen.findByRole("toolbar", { name: "Selected text" });
    expect(within(toolbar).getByRole("button", { name: "Comment" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask AI" })).toBeNull();
    expect(guest.asked()).toBe(0);
  });

  it("an older server without AI, or AI switched off, shows no Ask AI, and Comment stays", async () => {
    const { connector } = setup(as("member"), "/p/p_a", new ApiError(404, "not found"));
    await editorReady(connector);
    const toolbar = await screen.findByRole("toolbar", { name: "Selected text" });
    expect(within(toolbar).queryByRole("button", { name: "Ask AI" })).toBeNull();
    expect(within(toolbar).getByRole("button", { name: "Comment" })).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("going offline or online draws nothing of the workspace again; back online, it asks about AI again", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const { asked, commits, answer, unmount } = setup(as("owner"), SETTINGS_PATH);
    await waitFor(() => expect(aiLink()).not.toBeNull());
    await act(async () => await new Promise((done) => setTimeout(done, 0)));
    const drawn = commits();
    const before = asked();
    online.mockReturnValue(false);
    act(() => void dispatchEvent(new Event("offline")));
    // Every open tab would draw its whole page list again: 60 ms at a slow phone's speed with 10,000 pages.
    expect(commits()).toBe(drawn);
    expect(asked()).toBe(before);
    online.mockReturnValue(true);
    act(() => void dispatchEvent(new Event("online")));
    expect(commits()).toBe(drawn);
    await waitFor(() => expect(asked()).toBe(before + 1));
    // The same answer as before draws nothing either; a different one does.
    await act(async () => await new Promise((done) => setTimeout(done, 0)));
    expect(commits()).toBe(drawn);
    answer({ ...ON, mcpEnabled: true });
    act(() => void dispatchEvent(new Event("online")));
    await waitFor(() => expect(commits()).toBeGreaterThan(drawn));
    // Gone, it listens no longer.
    unmount();
    act(() => void dispatchEvent(new Event("online")));
    expect(asked()).toBe(before + 2);
  });

  it("tells answers about AI apart by every field, and null only from null", () => {
    expect(sameStatus(ON, { ...ON })).toBe(true);
    expect(sameStatus(null, null)).toBe(true);
    expect(sameStatus(ON, null)).toBe(false);
    expect(sameStatus(null, ON)).toBe(false);
    for (const change of [{ available: false }, { reason: "off" as const }, { where: null }, { privateAsked: true }, { privateAllowed: true }, { mcpEnabled: true }]) {
      expect(sameStatus(ON, { ...ON, ...change })).toBe(false);
    }
    // A field one answer has and the other hasn't, as from a server older or newer than the app.
    expect(sameStatus(ON, { ...ON, extra: 1 } as AiStatus)).toBe(false);
  });

  it("offline, the slash menu leaves Ask AI out and the toolbar's is turned off; back online, both are there", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const { connector } = setup(as("owner"), "/p/p_a");
    const editor = await editorReady(connector);
    const askAi = () => within(screen.getByRole("toolbar", { name: "Selected text" })).getByRole("button", { name: "Ask AI" }) as HTMLButtonElement;
    await waitFor(() => expect(askAi().disabled).toBe(false));
    online.mockReturnValue(false);
    act(() => void dispatchEvent(new Event("offline")));
    expect(askAi().disabled).toBe(true);
    const slash = () => {
      act(() => {
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
        editor.commands.splitBlock();
        editor.commands.insertContent("/as");
      });
      return screen.queryAllByRole("option").map((o) => o.querySelector("strong")?.textContent);
    };
    expect(slash()).not.toContain("Ask AI");
    online.mockReturnValue(true);
    act(() => void dispatchEvent(new Event("online")));
    expect(slash()).toContain("Ask AI");
    act(() => void editor.commands.setTextSelection({ from: 1, to: 6 }));
    expect(askAi().disabled).toBe(false);
  });

  it("asks for the status again when the window comes back; without a connection what was known stands", async () => {
    const { connector, asked, answer } = setup(as("member"), "/p/p_a");
    await editorReady(connector);
    const askAi = () => within(screen.getByRole("toolbar", { name: "Selected text" })).queryByRole("button", { name: "Ask AI" });
    await waitFor(() => expect(askAi()).not.toBeNull());
    const before = asked();
    answer(new ApiError(0, "can't reach the server"));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(asked()).toBe(before + 1));
    expect(askAi()).not.toBeNull();
    // A hidden window isn't asked; one shown again is.
    answer({ ...ON, available: false, reason: "off" });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    expect(asked()).toBe(before + 1);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(askAi()).toBeNull());
    expect(asked()).toBe(before + 2);
    // A server error, such as one restarting, leaves AI as it was; a definite no takes it away.
    answer(ON);
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(askAi()).not.toBeNull());
    answer(new ApiError(502, "bad gateway"));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(asked()).toBe(before + 4));
    expect(askAi()).not.toBeNull();
    answer(new ApiError(403, "no access"));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(askAi()).toBeNull());
  });

  it("only the latest status counts, however the answers come back", async () => {
    const { api, connector } = setup(as("member"), "/p/p_a");
    await editorReady(connector);
    await screen.findByRole("button", { name: "Ask AI" });
    const pending: Array<(s: AiStatus) => void> = [];
    api.aiStatus = () => new Promise<AiStatus>((resolve) => pending.push(resolve));
    act(() => void window.dispatchEvent(new Event("focus")));
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(pending).toHaveLength(2));
    // The second, newer answer says AI is off; the first, older one comes back after it saying it's on.
    await act(async () => pending[1]!({ ...ON, available: false, reason: "off" }));
    await act(async () => pending[0]!(ON));
    expect(screen.queryByRole("button", { name: "Ask AI" })).toBeNull();
  });

  it("an answer refused because AI was turned off asks for the status again", async () => {
    const { api, connector, asked, go } = setup(as("member"), "/p/p_a");
    api.askInline = async () => {
      throw new ApiError(403, "AI is off in this workspace", "off");
    };
    go("/p/p_a");
    await editorReady(connector);
    fireEvent.click(await screen.findByRole("button", { name: "Ask AI" }));
    const before = asked();
    fireEvent.click(screen.getByRole("button", { name: "Improve writing" }));
    await screen.findByText("AI is off in this workspace");
    await waitFor(() => expect(asked()).toBe(before + 1));
  });

  it("the toolbar's Comment starts a thread on the selection in the comments panel", async () => {
    const { connector } = setup(as("member"), "/p/p_a");
    await editorReady(connector);
    fireEvent.click(within(await screen.findByRole("toolbar", { name: "Selected text" })).getByRole("button", { name: "Comment" }));
    expect(await screen.findByLabelText("New comment on “Hello”")).toBeTruthy();
  });

  it("shows the choice the server took though asking again fails, and an answer from before it changes nothing", async () => {
    const { api, answer } = setup(as("member"), AI_PATH, { ...OWN, privateAllowed: true });
    api.setAiPrivate = async () => void answer(new ApiError(0, "offline"));
    await waitFor(() => expect(choice()?.checked).toBe(true));
    let late!: (status: AiStatus) => void;
    const ask = api.aiStatus;
    api.aiStatus = () => new Promise((resolve) => (late = resolve));
    act(() => void window.dispatchEvent(new Event("focus")));
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(late).toBeTypeOf("function");
    api.aiStatus = ask;
    fireEvent.click(choice()!);
    await waitFor(() => expect(choice()!.getAttribute("aria-busy")).toBe("false"));
    await act(async () => late({ ...OWN, privateAllowed: true }));
    expect(choice()!.checked).toBe(false);
  });

  it("shows it turned on, too, though asking again fails", async () => {
    const { api, answer } = setup(as("member"), AI_PATH, OWN);
    api.setAiPrivate = async () => void answer(new ApiError(0, "offline"));
    await waitFor(() => expect(choice()?.checked).toBe(false));
    fireEvent.click(choice()!);
    await waitFor(() => expect(choice()!.getAttribute("aria-busy")).toBe("false"));
    expect(choice()!.checked).toBe(true);
  });

  it("shows what the server holds when its answer to a change was lost, and a refusal changes nothing", async () => {
    const { api, answer } = setup(as("member"), AI_PATH, OWN);
    await waitFor(() => expect(choice()?.checked).toBe(false));
    api.setAiPrivate = async () => Promise.reject(new ApiError(500, "broken"));
    fireEvent.click(choice()!);
    expect((await screen.findByRole("alert")).textContent).toBe("AI may not use your Private pages yet: broken");
    expect(choice()!.checked).toBe(false);
    api.setAiPrivate = async (allowed) => {
      answer({ ...OWN, privateAllowed: allowed });
      throw new ApiError(0, "can't reach the server");
    };
    fireEvent.click(choice()!);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/may not have been saved/));
    await waitFor(() => expect(choice()!.checked).toBe(true));
  });

  it("never shows one workspace's choice in another, nor puts a late answer there", async () => {
    const two: Account = { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "member" }, { id: "w_2", name: "Lab", role: "member" }] };
    const { api, answer, go } = setup(two, AI_PATH, { ...OWN, privateAllowed: true });
    await waitFor(() => expect(choice()?.checked).toBe(true));
    let late!: () => void;
    api.setAiPrivate = () => new Promise((resolve) => (late = () => resolve(undefined)));
    fireEvent.click(choice()!);
    answer(new ApiError(0, "offline"));
    pickNow("Lab");
    await waitFor(() => expect(api.workspace()).toBe("w_2"));
    go(AI_PATH);
    await screen.findByText(/once this device reaches the server/);
    expect(choice()).toBeNull();
    answer({ ...OWN, privateAllowed: true });
    act(() => void window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(choice()?.checked).toBe(true));
    await act(async () => (answer(new ApiError(0, "offline")), late()));
    expect(choice()!.checked).toBe(true);
  });

  it("comes under an owner's settings once those have loaded, or can't", async () => {
    const { api } = fakeWorld([page({ id: "p_a", title: "Alpha" })], as("owner"));
    api.aiStatus = async () => OWN;
    let fail!: (e: Error) => void;
    api.aiSettings = () => new Promise((_, reject) => (fail = reject));
    render(<Workspace api={api} connect={fakeConnector().connect} rows={fakeWorld([], as("owner")).rows} path={AI_PATH} navigate={() => {}} />);
    await waitFor(() => expect(fail).toBeTypeOf("function"));
    await act(async () => {});
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(choice()).toBeNull();
    await act(async () => fail(new ApiError(0, "offline")));
    await waitFor(() => expect(choice()).not.toBeNull());
  });
});

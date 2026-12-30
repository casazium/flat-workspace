// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, SERVER_AWAY, type AiStatus, type ApplyRequest, type ChatLine, type ChatProposal, type ChatRequest } from "../workspace/api.ts";
import { asNewPage, ASK_FOR_CHANGE, atTop, ChatPanel, elsewhere, MAX_SENT_CHARS, MAX_SENT_MESSAGES, proposalTitle, sentMessages, titlesIn, type ChatPanelProps } from "./ChatPanel.tsx";

/** The chat panel (M6 PR 2c): asking, the answer as it streams, pages read, proposals applied or not, and refusals. */
afterEach(cleanup);

const READY: AiStatus = { available: true, reason: null, where: "Answers by Claude, through Studio's managed AI", privateAsked: false, privateAllowed: false, mcpEnabled: false };
const EDIT: ChatProposal = { id: "pr_1", tool: "edit_page", input: { pageId: "p_1", place: "end", markdown: "Added" }, preview: { page: { id: "p_1", title: "Plan" }, markdown: "Added", removed: null } };

const RENAME: ChatProposal = { id: "pr_9", tool: "rename_page", input: { pageId: "p_1", title: "Bob's Page", was: "" }, preview: { page: { id: "p_1", title: "" }, title: "Bob's Page" } };
/** The same page's title cut short, as a small model may send it, which RENAME then corrects. */
const CUT: ChatProposal = { ...RENAME, id: "pr_8", input: { pageId: "p_1", title: "Bob", was: "" }, preview: { page: { id: "p_1", title: "" }, title: "Bob" } };
const WAITING = "Nothing changes until you press Apply.";
const HELD = "Nothing has changed. You can apply this once the answer is finished.";
const REPLACED = "Replaced by a newer one below.";
const card = (title: string) => within(screen.getByRole("region", { name: `Proposed: Rename “Untitled” to “${title}”` }));
const NOTHING = "This answer didn't propose or make any changes.";
const WHATEVER = "Nothing was added or changed, whatever this answer says.";

/** An answer the test feeds line by line, ended when it says. */
function answer() {
  let feed: ((line: ChatLine) => void) | null = null;
  let finish: (() => void) | null = null;
  let fail: ((e: unknown) => void) | null = null;
  const asked: ChatRequest[] = [];
  const signals: AbortSignal[] = [];
  const ask: ChatPanelProps["ask"] = (request, signal, onLine) => {
    asked.push(request);
    signals.push(signal);
    feed = onLine;
    return new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
      signal.addEventListener("abort", () => reject(new DOMException("stopped", "AbortError")));
    });
  };
  return {
    ask,
    asked,
    signals,
    line: (l: ChatLine) => act(() => feed!(l)),
    end: async () => act(async () => finish!()),
    fail: async (e: unknown) => act(async () => fail!(e)),
  };
}

function setup(over: Partial<ChatPanelProps> = {}) {
  const a = answer();
  const calls: string[] = [];
  const applied: ApplyRequest[] = [];
  let applyResult: () => Promise<Record<string, string>> = async () => ({ pageId: "p_1" });
  const props: ChatPanelProps = {
    status: READY,
    online: true,
    pageId: "p_open",
    privatePage: false,
    narrow: false,
    ask: a.ask,
    apply: (request) => {
      applied.push(request);
      return applyResult();
    },
    allowPrivate: async () => void calls.push("allow"),
    pageHref: (id) => `/p/${id}`,
    onOpenPage: (id) => void calls.push(`open ${id}`),
    onClose: () => void calls.push("close"),
    onStale: () => void calls.push("stale"),
    ...over,
  };
  const view = render(<ChatPanel {...props} />);
  const box = () => screen.getByLabelText("Message") as HTMLTextAreaElement;
  const send = (text: string) => {
    fireEvent.change(box(), { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
  };
  return { ...a, calls, applied, box, send, setApply: (f: typeof applyResult) => (applyResult = f), rerender: (more: Partial<ChatPanelProps>) => view.rerender(<ChatPanel {...props} {...more} />) };
}

describe("positive", () => {
  it("shows a figure as the table does when the model parts it with spaces, and sends it on that way, until a new chat", async () => {
    const t = setup();
    const total = new Intl.NumberFormat().format(5_628_000);
    // The page's own spaces are looked for as plain ones, whatever this machine's style parts thousands with.
    const says = (text: string) => screen.getByText(text.replace(/\s/g, " "));
    t.send("What is the total income?");
    t.line({ type: "step", tool: "summarize_rows" });
    t.line({ type: "figures", written: [total] });
    // Still at work: the figures alone don't end the answer.
    expect(screen.getByText("Worked out the figures. Thinking…")).toBeTruthy();
    for (const text of ["It is 5\u202f", "628\u202f000", "."]) t.line({ type: "text", text });
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(says(`It is ${total}.`)).toBeTruthy();
    t.send("Again?");
    expect(t.asked[1]!.messages[1]).toMatchObject({ role: "assistant", text: `It is ${total}.` });
    t.line({ type: "text", text: "Still 5\u202f628\u202f000, as I said." });
    await t.end();
    expect(says(`Still ${total}, as I said.`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    t.send("Hello");
    t.line({ type: "text", text: "Call 5\u202f628\u202f000." });
    await t.end();
    expect(document.querySelector(".chat-answer .chat-text")!.textContent).toBe("Call 5\u202f628\u202f000.");
  });

  it("says when figures were worked out, and not that a change is on its way", () => {
    const t = setup();
    t.send("What is the total income?");
    t.line({ type: "step", tool: "summarize_rows" });
    expect(screen.getByText("Worked out the figures. Thinking…")).toBeTruthy();
  });

  it("asks with the open page, streams the answer with the step and the pages it read, and opens a cited page", async () => {
    const t = setup();
    t.send("When is the launch?");
    expect(t.asked[0]).toMatchObject({ pageId: "p_open", messages: [{ role: "user", text: "When is the launch?" }] });
    expect(t.asked[0]!.chatId).toMatch(/^chat_[0-9a-f-]{36}$/);
    t.line({ type: "step", tool: "get_page" });
    expect(screen.getByText("Read a page. Thinking…")).toBeTruthy();
    t.line({ type: "cite", pageId: "p_1", title: "Launch" });
    t.line({ type: "text", text: "It's on Friday, see [Launch](fw-page:p_1)." });
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(screen.queryByText("Read a page. Thinking…")).toBeNull();
    const links = screen.getAllByRole("link", { name: "Launch" });
    expect(links.map((l) => l.getAttribute("href"))).toEqual(["/p/p_1", "/p/p_1"]);
    fireEvent.click(links[0]!);
    expect(t.calls).toEqual(["open p_1"]);
    expect(screen.getByText("Answers by Claude, through Studio's managed AI")).toBeTruthy();
  });

  it("sends the conversation so far, the same chat, on the next question", async () => {
    const t = setup();
    t.send("First");
    t.line({ type: "text", text: "One" });
    await t.end();
    t.send("Second");
    expect(t.asked[1]!.messages).toEqual([
      { role: "user", text: "First" },
      { role: "assistant", text: "One" },
      { role: "user", text: "Second" },
    ]);
    expect(t.asked[1]!.chatId).toBe(t.asked[0]!.chatId);
  });

  it("shows a proposal, applies it with its key, and links to what changed", async () => {
    const t = setup();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    await t.end();
    expect(screen.getByRole("region", { name: "Proposed: Add to “Plan”" })).toBeTruthy();
    expect(screen.getByText("Added")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied).toEqual([{ chatId: t.asked[0]!.chatId, tool: "edit_page", input: EDIT.input, idempotencyKey: expect.stringMatching(/^apply_/) }]);
    fireEvent.click(screen.getByRole("link", { name: "Open it" }));
    expect(t.calls).toEqual(["open p_1"]);
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  it("shows a new title as old to new, and applies it", async () => {
    const t = setup();
    t.send("Change the title to Bob's Page");
    t.line({ type: "proposal", proposal: RENAME });
    t.line({ type: "text", text: "Proposed." });
    await t.end();
    expect(screen.getByRole("region", { name: "Proposed: Rename “Untitled” to “Bob's Page”" })).toBeTruthy();
    expect(screen.queryByText(NOTHING)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied).toMatchObject([{ tool: "rename_page", input: RENAME.input }]);
    fireEvent.click(screen.getByRole("link", { name: "Open it" }));
    expect(t.calls).toEqual(["open p_1"]);
  });

  it("a corrected title takes the place of the first card, which keeps no buttons, and only the new one is applied", async () => {
    const t = setup();
    t.send("rename page to Bob's Page");
    t.line({ type: "proposal", proposal: CUT });
    t.line({ type: "proposal", proposal: RENAME, replaces: CUT.id });
    await t.end();
    expect(card("Bob").getByRole("status").textContent).toBe(REPLACED);
    expect(card("Bob").queryAllByRole("button")).toEqual([]);
    expect(screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Proposed: Rename “Untitled” to “Bob”", "Proposed: Rename “Untitled” to “Bob's Page”"]);
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied).toMatchObject([{ tool: "rename_page", input: RENAME.input }]);
  });

  it("a card says nothing changes until Apply, only while it waits", async () => {
    const t = setup();
    t.send("Rename it");
    t.line({ type: "proposal", proposal: RENAME });
    t.line({ type: "text", text: "The page has been renamed." });
    await t.end();
    expect(screen.getAllByText(WAITING)).toHaveLength(1);
    let answer_: (r: Record<string, string>) => void = () => {};
    t.setApply(() => new Promise((resolve) => (answer_ = resolve)));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.queryByText(WAITING)).toBeNull();
    await act(async () => answer_({ pageId: "p_1" }));
    expect(screen.getByText(/Applied\./)).toBeTruthy();
    expect(screen.queryByText(WAITING)).toBeNull();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    await t.end();
    expect(screen.getAllByText(WAITING)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText(WAITING)).toBeNull();
  });

  it("says nothing was changed under a finished answer that proposed nothing, the latest one only", async () => {
    const t = setup();
    t.send("go ahead");
    t.line({ type: "text", text: "I can't tell which page you mean." });
    expect(screen.queryByText(NOTHING)).toBeNull();
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(screen.getAllByText(NOTHING)).toHaveLength(1);
    t.send("Really?");
    expect(screen.queryByText(NOTHING)).toBeNull();
    t.line({ type: "text", text: "No." });
    await t.end();
    expect(screen.getAllByText(NOTHING)).toHaveLength(1);
  });

  it("says plainly that nothing changed under an answer that claims it did, whatever was asked, with the way to ask for it", async () => {
    const t = setup();
    t.send("What is the total income?");
    t.line({ type: "text", text: "The total is 5. I added this as a new row." });
    expect(screen.queryByText(WHATEVER)).toBeNull();
    await t.end();
    expect(screen.getByText(WHATEVER)).toBeTruthy();
    expect(screen.queryByText(NOTHING)).toBeNull();
    expect(screen.getByRole("button", { name: "Ask for it as a change" })).toBeTruthy();
  });

  it("says nothing about changes under the answer to a plain question", async () => {
    const t = setup();
    t.send("What is the total income?");
    t.line({ type: "text", text: "The total is 5." });
    await t.end();
    for (const note of [NOTHING, WHATEVER]) expect(screen.queryByText(note)).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask for it as a change" })).toBeNull();
  });

  it("keeps a note under a claim after a plain question, when an earlier change was proposed too", async () => {
    const t = setup();
    t.send("Add a line");
    expect(t.asked[0]).not.toHaveProperty("stands");
    t.line({ type: "proposal", proposal: EDIT });
    await t.end();
    t.send("What is the total income?");
    expect(t.asked[1]!.stands).toBe(true);
    t.line({ type: "text", text: "The total is 5. I added this as a new row." });
    await t.end();
    expect(screen.getByText(NOTHING)).toBeTruthy();
  });

  it("keeps what it said before going on with pages it left out, whatever is taken back after (decision 0176)", async () => {
    const t = setup();
    t.send("add three pages");
    const shown = () => document.querySelector(".chat-answer .chat-text")?.textContent;
    t.line({ type: "text", text: "I made one." });
    t.line({ type: "step", tool: "create_page" });
    t.line({ type: "text", text: "create_page({" });
    t.line({ type: "restart" });
    expect(shown()).toBe("I made one.");
    t.line({ type: "text", text: "And the others." });
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(shown()).toBe("I made one.\n\nAnd the others.");
  });

  it("swaps an answer that is asked for again for the second, and puts the first back once when that fails", async () => {
    for (const fails of [false, true]) {
      const t = setup();
      t.send("add the incomes");
      const shown = () => document.querySelector(".chat-answer .chat-text")?.textContent;
      t.line({ type: "text", text: "Looking." });
      t.line({ type: "step", tool: "summarize_rows" });
      t.line({ type: "text", text: "The total is 5. I added a row." });
      t.line({ type: "restart", claim: "again" });
      expect(shown()).toBe("Looking.");
      t.line({ type: "text", text: "The total is 5." });
      if (fails) {
        t.line({ type: "step", tool: "search" });
        t.line({ type: "text", text: "It" });
        t.line({ type: "restart", claim: "back" });
        t.line({ type: "text", text: "The total is 5. I added a row." });
      }
      t.line({ type: "done", stop: "end" });
      await t.end();
      expect(shown()).toBe(`Looking.\n\nThe total is 5.${fails ? " I added a row." : ""}`);
      cleanup();
    }
  });

  it("puts the whole first answer back when it is stopped, or cut off, while asked for again, unless a change was proposed", async () => {
    for (const how of ["stop", "cut", "proposed"]) {
      const t = setup();
      t.send("add the incomes");
      t.line({ type: "text", text: "The total is 5. I added a row." });
      t.line({ type: "restart", claim: "again" });
      if (how === "proposed") t.line({ type: "proposal", proposal: EDIT });
      t.line({ type: "text", text: "The" });
      if (how === "stop") {
        fireEvent.click(screen.getByRole("button", { name: "Stop" }));
        await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
      } else await t.fail(new Error("cut off"));
      expect(document.querySelector(".chat-answer .chat-text")!.textContent).toBe(how === "proposed" ? "The" : "The total is 5. I added a row.");
      cleanup();
    }
  });

  it("doesn't contradict an answer that may mean what an earlier one proposed, unless that was discarded", async () => {
    for (const discard of [false, true]) {
      const t = setup();
      t.send("Add a line");
      t.line({ type: "proposal", proposal: EDIT });
      await t.end();
      if (discard) fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      t.send("Did you?");
      t.line({ type: "text", text: "Yes, I added it to the page." });
      await t.end();
      expect(screen.getByText(discard ? WHATEVER : NOTHING)).toBeTruthy();
      cleanup();
    }
  });

  it("discards a proposal, and starts a new chat with a new id", async () => {
    const t = setup();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    await t.end();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.getByText("Discarded.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(screen.queryByText("Add a line")).toBeNull();
    t.send("Again");
    expect(t.asked[1]!.chatId).not.toBe(t.asked[0]!.chatId);
    expect(t.asked[1]!.messages).toEqual([{ role: "user", text: "Again" }]);
  });

  it("sends with Enter, and Shift+Enter makes a new line instead", async () => {
    const t = setup();
    fireEvent.change(t.box(), { target: { value: "Hi" } });
    fireEvent.keyDown(t.box(), { key: "Enter", shiftKey: true });
    expect(t.asked).toHaveLength(0);
    fireEvent.keyDown(t.box(), { key: "Enter" });
    expect(t.asked).toHaveLength(1);
  });
});

describe("negative", () => {
  it("a call the model wrote as text goes, and the reason stands alone", async () => {
    const t = setup();
    t.send("Rename it");
    t.line({ type: "text", text: "I'll rename it." });
    t.line({ type: "restart" });
    t.line({ type: "error", code: "written", message: "this model wrote out a step" });
    await t.end();
    expect(screen.queryByText(/I'll rename it/)).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe("this model wrote out a step");
    expect(screen.queryByText(NOTHING)).toBeNull();
    // Nor is the question that came to nothing sent again beside the next one.
    t.send("Again");
    expect(t.asked[1]!.messages).toEqual([{ role: "user", text: "Again" }]);
  });

  it("a card that corrects one this answer doesn't have stands on its own", async () => {
    const t = setup();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    t.line({ type: "proposal", proposal: RENAME, replaces: "pr_nothing" });
    await t.end();
    expect(screen.getAllByRole("button", { name: "Apply" })).toHaveLength(2);
    expect(screen.queryByText(REPLACED)).toBeNull();
  });

  it("a failed Apply doesn't say nothing changed, since it may have been made and its answer lost", async () => {
    const t = setup();
    t.send("Rename it");
    t.line({ type: "proposal", proposal: RENAME });
    await t.end();
    t.setApply(async () => {
      throw new ApiError(503, "no answer came");
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText("no answer came")).toBeTruthy());
    expect(screen.queryByText(WAITING)).toBeNull();
    expect(screen.queryByText(HELD)).toBeNull();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
  });

  it("a new title can't be applied or discarded while its answer is written, since it may still be corrected", async () => {
    const t = setup();
    t.send("Rename it");
    t.line({ type: "proposal", proposal: CUT });
    const buttons = () => ["Apply", "Discard"].map((name) => screen.getByRole("button", { name }) as HTMLButtonElement);
    expect(buttons().map((b) => b.disabled)).toEqual([true, true]);
    expect(screen.getByText(HELD)).toBeTruthy();
    buttons().forEach((b) => fireEvent.click(b));
    expect(t.applied).toEqual([]);
    // The one that replaces it, just where it was, can't either, until the answer ends.
    t.line({ type: "proposal", proposal: RENAME, replaces: CUT.id });
    expect(buttons().map((b) => b.disabled)).toEqual([true, true]);
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(buttons().map((b) => b.disabled)).toEqual([false, false]);
    expect(screen.queryByText(HELD)).toBeNull();
    expect(screen.getAllByText(WAITING)).toHaveLength(1);
  });

  it("says why chat can't answer, and takes no question", () => {
    for (const [status, online, words] of [
      [null, true, "Checking AI…"],
      [{ ...READY, available: false, reason: "off" }, true, "AI is off in this workspace."],
      [{ ...READY, available: false, reason: "key-broken" }, true, "The workspace's AI key stopped working: an admin must save a new one."],
      [READY, false, "Chat needs a connection. Try again once you're online."],
    ] as const) {
      const t = setup({ status, online });
      expect(screen.getByText(words)).toBeTruthy();
      expect(t.box().disabled).toBe(true);
      cleanup();
    }
  });

  it("shows a refusal in the answer, and asks about AI again where it says AI changed", async () => {
    const t = setup();
    t.send("Hi");
    t.line({ type: "error", code: "off", message: "the workspace's AI settings changed: ask again" });
    await t.end();
    expect(screen.getByRole("alert").textContent).toBe("the workspace's AI settings changed: ask again");
    expect(t.calls).toEqual(["stale"]);
  });

  it("shows a refusal before the answer starts, and a lost connection in our words", async () => {
    const t = setup();
    t.send("Hi");
    await t.fail(new ApiError(429, "you have reached today's AI limit: it starts again at midnight UTC", "day-cap"));
    expect(screen.getByRole("alert").textContent).toContain("midnight UTC");
    // The question goes back in the box, and isn't sent twice when asked again.
    expect(t.box().value).toBe("Hi");
    t.send("Hi");
    expect(t.asked[1]!.messages).toEqual([{ role: "user", text: "Hi" }]);
    await t.fail(new ApiError(0, "can't reach the server"));
    expect(screen.getAllByRole("alert").at(-1)!.textContent).toBe("Chat needs a connection. Try again once you're online.");
    // Private pages disallowed elsewhere: what the app knows about AI is asked again.
    t.send("Once more");
    await t.fail(new ApiError(403, "your Private pages aren't sent to the workspace's own AI unless you allow it", "private"));
    expect(t.calls).toContain("stale");
  });

  it("says when the page changed before Apply, changes nothing, and asks again", async () => {
    const t = setup();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    await t.end();
    t.setApply(async () => {
      throw new ApiError(409, "the page changed since it was read; read it again", "changed");
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/The page changed since this was proposed/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Ask again" }));
    expect(t.asked[1]!.messages.at(-1)!.text).toMatch(/Read it again and propose the change again/);
  });

  it("keeps Apply for a failure, and tries again with the same key", async () => {
    const t = setup();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    await t.end();
    t.setApply(async () => {
      throw new ApiError(503, "the page service didn't answer");
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText("the page service didn't answer")).toBeTruthy());
    t.setApply(async () => ({}));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied[1]!.idempotencyKey).toBe(t.applied[0]!.idempotencyKey);
    expect(screen.queryByRole("link", { name: "Open it" })).not.toBeNull();
  });
});

describe("edge cases", () => {
  it("follows the browser's own sense of being online when not told, as the workspace leaves it to", () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      const t = setup({ online: undefined });
      expect(screen.getByText("Chat needs a connection. Try again once you're online.")).toBeTruthy();
      expect(t.box().disabled).toBe(true);
      online.mockReturnValue(true);
      act(() => void dispatchEvent(new Event("online")));
      expect(screen.queryByText("Chat needs a connection. Try again once you're online.")).toBeNull();
      expect(t.box().disabled).toBe(false);
    } finally {
      online.mockRestore();
    }
  });

  it("other changes can be applied while the answer goes on, and an earlier answer's new title during the next", async () => {
    const t = setup();
    t.send("Rename it");
    t.line({ type: "proposal", proposal: RENAME });
    await t.end();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    expect(screen.getAllByRole("button", { name: "Apply" }).map((b) => (b as HTMLButtonElement).disabled)).toEqual([false, false]);
    expect(screen.getAllByText(WAITING)).toHaveLength(2);
    fireEvent.click(card("Bob's Page").getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    await t.end();
  });

  it("an answer stopped or broken off leaves its new title to apply", async () => {
    for (const how of ["stop", "break"] as const) {
      const t = setup();
      t.send("Rename it");
      t.line({ type: "proposal", proposal: RENAME });
      if (how === "stop") await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop" })));
      else await t.fail(new ApiError(502, "broke off"));
      await waitFor(() => expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
      cleanup();
    }
  });

  it("drops the words since the round began when another model takes over", async () => {
    const t = setup();
    t.send("Hi");
    t.line({ type: "text", text: "Let me look. " });
    t.line({ type: "step", tool: "search" });
    t.line({ type: "text", text: "Half an ans" });
    t.line({ type: "restart" });
    t.line({ type: "text", text: "Found it." });
    await t.end();
    expect(screen.getByText("Let me look. Found it.")).toBeTruthy();
  });

  it("follows the answer to its end, and stays where the person scrolled up to read until they're back at the end", async () => {
    const t = setup();
    const log = document.querySelector(".chat-log") as HTMLElement;
    let top = 0;
    Object.defineProperty(log, "scrollHeight", { configurable: true, get: () => 1000 });
    Object.defineProperty(log, "clientHeight", { configurable: true, get: () => 200 });
    Object.defineProperty(log, "scrollTop", { configurable: true, get: () => top, set: (v: number) => (top = v) });
    t.send("Hi");
    t.line({ type: "text", text: "One." });
    expect(top).toBe(1000);
    top = 100;
    fireEvent.scroll(log);
    t.line({ type: "text", text: " Two." });
    expect(top).toBe(100);
    top = 790;
    fireEvent.scroll(log);
    t.line({ type: "text", text: " Three." });
    await t.end();
    expect(top).toBe(1000);
  });

  it("starts each round's words, after the tools it used, as a paragraph of its own", async () => {
    const t = setup();
    t.send("Hi");
    t.line({ type: "text", text: "I'll look that up." });
    t.line({ type: "step", tool: "get_page" });
    t.line({ type: "cite", pageId: "p_1", title: "Plan" });
    t.line({ type: "text", text: "The launch is Friday." });
    await t.end();
    expect(document.querySelector(".chat-answer .chat-text")!.textContent).toBe("I'll look that up.\n\nThe launch is Friday.");
    // Sent back as it was shown.
    t.send("Thanks");
    expect(t.asked[1]!.messages.map((m) => m.text)).toEqual(["Hi", "I'll look that up.\n\nThe launch is Friday.", "Thanks"]);
  });

  it("keeps New chat until an Apply in progress has its answer, so its result isn't lost", async () => {
    const t = setup();
    let done: (v: Record<string, string>) => void = () => {};
    t.setApply(() => new Promise((r) => (done = r)));
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    await t.end();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect((screen.getByRole("button", { name: "New chat" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => done({ pageId: "p_1" }));
    expect((screen.getByRole("button", { name: "New chat" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps an earlier round's words when another model takes over a round whose calls all went past the limit", async () => {
    const t = setup();
    t.send("Hi");
    t.line({ type: "text", text: "First." });
    t.line({ type: "step", tool: "get_page" });
    t.line({ type: "text", text: "Second." });
    // Steps the server sends for calls it didn't run still end the round.
    t.line({ type: "step", tool: "get_page" });
    t.line({ type: "text", text: "Half" });
    t.line({ type: "restart" });
    t.line({ type: "text", text: "Third." });
    await t.end();
    expect(document.querySelector(".chat-answer .chat-text")!.textContent).toBe("First.\n\nSecond.\n\nThird.");
  });

  it("doesn't send a Private page the person hasn't allowed, and asks them", async () => {
    const t = setup({ privatePage: true, status: { ...READY, privateAsked: true } });
    expect(screen.getByText(/isn't sent with your questions unless you allow it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow AI on my Private pages" }));
    await waitFor(() => expect(t.calls).toEqual(["allow"]));
    t.send("Hi");
    expect(t.asked[0]!.pageId).toBeNull();
    await t.end();
    // Once allowed, the page goes with the next question.
    t.rerender({ status: { ...READY, privateAsked: true, privateAllowed: true } });
    t.send("Again");
    expect(t.asked[1]!.pageId).toBe("p_open");
  });

  it("says when allowing Private pages fails, and lets the person try again", async () => {
    setup({ privatePage: true, status: { ...READY, privateAsked: true }, allowPrivate: async () => Promise.reject(new ApiError(0, "can't reach the server")) });
    fireEvent.click(screen.getByRole("button", { name: "Allow AI on my Private pages" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Chat needs a connection. Try again once you're online."));
    expect((screen.getByRole("button", { name: "Allow AI on my Private pages" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("stops an answer with Stop or Escape, and Escape closes it when nothing is asked", async () => {
    const t = setup();
    t.send("Hi");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Stopped."));
    expect(t.signals[0]!.aborted).toBe(true);
    t.send("Again");
    fireEvent.keyDown(t.box(), { key: "Escape" });
    await waitFor(() => expect(t.signals[1]!.aborted).toBe(true));
    expect(t.calls).toEqual([]);
    fireEvent.keyDown(t.box(), { key: "Escape" });
    expect(t.calls).toEqual(["close"]);
  });

  it("is a dialog over the screen on a phone", () => {
    setup({ narrow: true });
    expect(screen.getByRole("dialog", { name: "Chat" })).toBeTruthy();
  });

  it("sends the latest of a long conversation, words only, cutting a long answer", () => {
    const many = Array.from({ length: MAX_SENT_MESSAGES + 10 }, (_, i) => ({ role: "user" as const, text: `m${i}` }));
    expect(sentMessages(many)).toHaveLength(MAX_SENT_MESSAGES);
    expect(sentMessages(many).at(-1)!.text).toBe(`m${MAX_SENT_MESSAGES + 9}`);
    const long = [
      { role: "user" as const, text: "a".repeat(MAX_SENT_CHARS) },
      { role: "user" as const, text: "b" },
    ];
    expect(sentMessages(long)).toEqual([{ role: "user", text: "b" }]);
    const answer = { role: "assistant" as const, text: "x".repeat(50_000), step: null, cites: [], proposals: [], problem: null, done: true };
    const empty = { ...answer, text: " " };
    expect(sentMessages([{ role: "user", text: "q" }, answer, empty]).map((m) => m.text.length)).toEqual([1, 40_000]);
  });

  it("titles every kind of proposal, and leaves text without links as it is", () => {
    expect(proposalTitle({ ...EDIT, preview: { page: { id: "p", title: "" }, markdown: "x", removed: "y" } })).toBe("Change “Untitled”");
    const page = (parent: { id: string; title: string } | null, priv: boolean) => proposalTitle({ id: "p", tool: "create_page", input: {}, preview: { parent, private: priv, title: "Notes", markdown: "" } });
    expect([page({ id: "p", title: "Projects" }, false), page(null, true), page(null, false)]).toEqual([
      "New page “Notes” in “Projects”",
      "New page “Notes” in your Private pages",
      "New page “Notes” at the top of the workspace",
    ]);
    const row = (r: { id: string; title: string } | null) => proposalTitle({ id: "p", tool: r === null ? "create_row" : "update_row", input: {}, preview: { database: { id: "d", title: "Tasks" }, row: r, title: null, cells: [] } });
    expect([row(null), row({ id: "r", title: "Ship" })]).toEqual(["New row in “Tasks”", "Change “Ship” in “Tasks”"]);
    expect(titlesIn([])).toEqual(new Map());
  });

  it("shows a row proposal's title and values by their names", async () => {
    const t = setup();
    t.send("Add a task");
    t.line({ type: "proposal", proposal: { id: "pr_r", tool: "create_row", input: {}, preview: { database: { id: "d", title: "Tasks" }, row: null, title: "Ship", cells: [{ propertyId: "s", name: "Status", type: "select", value: "o_done", shown: "Done" }, { propertyId: "n", name: "Points", type: "number", value: 3, shown: "3" }] } } });
    await t.end();
    expect([...document.querySelectorAll(".proposal dl div")].map((d) => d.textContent)).toEqual(["TitleShip", "StatusDone", "Points3"]);
  });
});

/** What earlier answers proposed goes back with their words, and a way on when an answer only wrote (decision 0138). */
describe("earlier proposals", () => {
  const answered = (proposals: Array<[ChatProposal, string]>, text = "I proposed it.") =>
    ({ role: "assistant" as const, text, step: null, cites: [], proposals: proposals.map(([proposal, state]) => ({ proposal, state: state as "open", key: "k", problem: null, made: null, other: null })), problem: null, done: true });
  const user = (text: string) => ({ role: "user" as const, text });

  describe("positive", () => {
    it("go with the next question, saying what became of each", async () => {
      const t = setup();
      t.send("Rename it, and add a line");
      t.line({ type: "proposal", proposal: RENAME });
      t.line({ type: "proposal", proposal: EDIT });
      t.line({ type: "text", text: "Proposed both." });
      await t.end();
      fireEvent.click(screen.getAllByRole("button", { name: "Apply" })[0]!);
      await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
      t.send("And another");
      expect(t.asked[1]!.messages).toEqual([
        { role: "user", text: "Rename it, and add a line" },
        { role: "assistant", text: "Proposed both.", proposals: [{ tool: "rename_page", input: RENAME.input, state: "applied", made: "p_1" }, { tool: "edit_page", input: EDIT.input, state: "open" }] },
        { role: "user", text: "And another" },
      ]);
    });

    it("an answer that only wrote a change can be asked for it as one", async () => {
      const t = setup();
      t.send("add a paragraph");
      t.line({ type: "text", text: "This page has been updated." });
      await t.end();
      fireEvent.click(screen.getByRole("button", { name: "Ask for it as a change" }));
      expect(t.asked[1]!.messages.at(-1)).toEqual({ role: "user", text: ASK_FOR_CHANGE });
      // The button is gone: the focus is still in the panel, where Escape stops the answer.
      expect(document.activeElement).toBe(t.box());
      expect(screen.queryByRole("button", { name: "Ask for it as a change" })).toBeNull();
      t.line({ type: "proposal", proposal: EDIT });
      await t.end();
      expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
      expect(screen.queryByText(NOTHING)).toBeNull();
    });
  });

  describe("negative", () => {
    it("a replaced title isn't sent, nor one too long to give back", () => {
      const huge: ChatProposal = { ...EDIT, id: "pr_h", tool: "update_row", input: { cells: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`c${i}`, "x".repeat(5_000)])) } };
      expect(sentMessages([user("q"), answered([[CUT, "replaced"], [huge, "open"], [RENAME, "open"]])])[1]!.proposals).toEqual([{ tool: "rename_page", input: RENAME.input, state: "open" }]);
      expect(sentMessages([user("q"), answered([[CUT, "replaced"]])])[1]).toEqual({ role: "assistant", text: "I proposed it." });
    });

    it("no change can be asked for without a connection", async () => {
      const t = setup();
      t.send("add a paragraph");
      t.line({ type: "text", text: "Done." });
      await t.end();
      t.rerender({ online: false });
      expect((screen.getByRole("button", { name: "Ask for it as a change" }) as HTMLButtonElement).disabled).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("an answer with a card and no words keeps its question; one with neither doesn't", () => {
      expect(sentMessages([user("q"), answered([[EDIT, "discarded"]], ""), user("r")])).toEqual([user("q"), { role: "assistant", text: "", proposals: [{ tool: "edit_page", input: EDIT.input, state: "discarded" }] }, user("r")]);
      expect(sentMessages([user("q"), answered([], ""), user("r")])).toEqual([user("r")]);
      expect(sentMessages([])).toEqual([]);
    });

    it("a stopped answer's card goes, and each state a card can be in is said as it is", async () => {
      const t = setup();
      t.send("Add a line");
      t.line({ type: "proposal", proposal: EDIT });
      await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Stop" })));
      t.send("Go on");
      expect(t.asked[1]!.messages[1]).toEqual({ role: "assistant", text: "", proposals: [{ tool: "edit_page", input: EDIT.input, state: "open" }] });
      for (const state of ["applying", "changed", "failed"]) expect(sentMessages([user("q"), answered([[EDIT, state]])])[1]!.proposals![0]!.state).toBe(state);
    });

    it("only the latest go, with long texts cut, inside the conversation's limit", () => {
      const each = (n: number, from: number) => answered(Array.from({ length: n }, (_, i): [ChatProposal, string] => [{ ...EDIT, input: { n: from + i } }, "open"]));
      const sent = sentMessages([user("a"), each(15, 0), user("b"), each(15, 15)]);
      expect(sent.flatMap((m) => (m.proposals ?? []).map((p) => p.input["n"]))).toEqual(Array.from({ length: 20 }, (_, i) => 10 + i));
      const long = answered([[{ ...EDIT, input: { ...EDIT.input, markdown: "y".repeat(50_000) } }, "open"]]);
      expect((sentMessages([long])[0]!.proposals![0]!.input["markdown"] as string).length).toBe(1_000);
      expect(sentMessages([long])[0]!.proposals![0]!.cut).toBe(true);
      const full = [user("a".repeat(MAX_SENT_CHARS - 20)), each(1, 0)];
      expect(sentMessages(full)).toHaveLength(1);
    });
  });
});

/** Chat refused to make a Private page the person hasn't let this AI into (decision 0140). */
const NOT_ALLOWED = /chat needs your permission to make a Private page/;
const ALLOW = { name: "Allow AI on my Private pages" };
const asking = { ...READY, privateAsked: true };
const refused = async (t: ReturnType<typeof setup>) => {
  t.send("make a private page");
  t.line({ type: "step", tool: "create_page" });
  t.line({ type: "private" });
  t.line({ type: "text", text: "I can't make it." });
  t.line({ type: "done", stop: "end" });
};

describe("positive: a Private page refused", () => {
  it("offers to allow it, whichever page is open, and says to ask again once allowed", async () => {
    const t = setup({ status: asking });
    expect(screen.queryByRole("button", ALLOW)).toBeNull();
    await refused(t);
    await t.end();
    expect(screen.getByText(NOT_ALLOWED).textContent).not.toContain("ask again");
    expect(screen.getByText(/can't read or make Private pages for you unless you allow it/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", ALLOW));
    await waitFor(() => expect(t.calls).toEqual(["allow"]));
    t.rerender({ status: { ...asking, privateAllowed: true } });
    expect(screen.queryByRole("button", ALLOW)).toBeNull();
    expect(screen.getByText(NOT_ALLOWED).textContent).toContain("It has it now, so ask again.");
  });
});

describe("negative: a Private page refused", () => {
  it("has no button that would ask for the same page as any change", async () => {
    const t = setup({ status: asking });
    await refused(t);
    await t.end();
    expect(screen.queryByRole("button", { name: "Ask for it as a change" })).toBeNull();
    expect(screen.queryByText(NOTHING, { exact: false })).toBeNull();
  });

  it("offers nothing while the answer is being written, or while chat isn't available", async () => {
    const t = setup({ status: asking });
    await refused(t);
    expect(screen.queryByRole("button", ALLOW)).toBeNull();
    expect(screen.queryByText(NOT_ALLOWED)).toBeNull();
    await t.end();
    expect(screen.queryByRole("button", ALLOW)).not.toBeNull();
    t.rerender({ status: asking, online: false });
    expect(screen.queryByRole("button", ALLOW)).toBeNull();
  });
});

describe("edge cases: a Private page refused", () => {
  it("shows what was proposed beside it, still offering to allow the rest", async () => {
    const t = setup({ status: asking });
    t.send("a private page and a new title");
    t.line({ type: "private" });
    t.line({ type: "proposal", proposal: RENAME });
    t.line({ type: "text", text: "One of two." });
    await t.end();
    expect(screen.queryByText(NOT_ALLOWED)).toBeNull();
    expect(screen.queryByRole("button", ALLOW)).not.toBeNull();
  });

  it("lets go of it with the next answer, and with a new chat", async () => {
    const t = setup({ status: asking });
    await refused(t);
    await t.end();
    t.send("never mind");
    expect(screen.queryByRole("button", ALLOW)).toBeNull();
    t.line({ type: "text", text: "Fine." });
    await t.end();
    expect(screen.queryByRole("button", ALLOW)).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask for it as a change" })).not.toBeNull();
    await refused(t);
    await t.end();
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    expect(screen.queryByRole("button", ALLOW)).toBeNull();
  });

  it("keeps the open page's own words when that page is Private too", async () => {
    const t = setup({ status: asking, privatePage: true });
    await refused(t);
    await t.end();
    expect(screen.getAllByRole("button", ALLOW)).toHaveLength(1);
    expect(screen.getByText(/This is one of your Private pages/)).toBeTruthy();
  });
});

/** Text for the end of a page whose Private state the server told. */
const adds = (over: { private?: boolean; markdown?: string; place?: unknown; removed?: string | null } = {}): ChatProposal => {
  const markdown = over.markdown ?? "## What LLMs are\n\nWords";
  return { id: "pr_a", tool: "edit_page", input: { pageId: "p_1", place: over.place ?? "end", markdown }, preview: { page: { id: "p_1", title: "Plan" }, markdown, removed: over.removed ?? null, private: over.private ?? false } };
};
const TO_PAGE = "Make it a new page instead";
const TO_PLAN = "Add it to “Plan” instead";

describe("positive: text made a new page instead", () => {
  it("switches the card, applies the page, and links to it", async () => {
    const t = setup();
    t.send("Add a page on LLMs");
    t.line({ type: "proposal", proposal: adds() });
    await t.end();
    t.setApply(async () => ({ pageId: "p_new" }));
    fireEvent.click(screen.getByRole("button", { name: TO_PAGE }));
    const card = within(screen.getByRole("region", { name: "Proposed: New page “What LLMs are” at the top of the workspace" }));
    expect(screen.queryByRole("region", { name: "Proposed: Add to “Plan”" })).toBeNull();
    expect(t.applied).toEqual([]);
    fireEvent.click(card.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(card.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied).toMatchObject([{ tool: "create_page", input: { parentId: null, title: "What LLMs are", markdown: "Words", private: false, from: "p_1" } }]);
    expect(card.queryByRole("button")).toBeNull();
    fireEvent.click(card.getByRole("link", { name: "Open it" }));
    expect(t.calls).toEqual(["open p_new"]);
  });

  it("switches back, keeps the keyboard's place, and applies the text to the page", async () => {
    const t = setup();
    t.send("Add words");
    t.line({ type: "proposal", proposal: adds() });
    await t.end();
    const button = screen.getByRole("button", { name: TO_PAGE });
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: TO_PLAN }));
    fireEvent.click(screen.getByRole("button", { name: TO_PLAN }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied).toMatchObject([{ tool: "edit_page", input: adds().input }]);
  });
});

describe("negative: text made a new page instead", () => {
  it("isn't offered for a change in place, text after a block, no text, another kind of card, or where Private wasn't told", () => {
    expect(asNewPage(adds({ removed: "Old", place: { from: "a", to: "a", hashes: [] } }))).toBeNull();
    expect(asNewPage(adds({ place: { after: "b", hashes: ["h"] } }))).toBeNull();
    expect(asNewPage(adds({ markdown: " \n" }))).toBeNull();
    expect(asNewPage(RENAME)).toBeNull();
    expect(asNewPage(EDIT)).toBeNull();
    expect(asNewPage(adds())).not.toBeNull();
  });

  it("isn't offered once Apply was pressed, even if it failed, since the change may have been made", async () => {
    const t = setup();
    t.send("Add words");
    t.line({ type: "proposal", proposal: adds() });
    await t.end();
    t.setApply(async () => {
      throw new ApiError(500, "Something went wrong");
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.queryByRole("button", { name: TO_PAGE })).toBeNull();
    await waitFor(() => expect(screen.getByText("Something went wrong")).toBeTruthy());
    expect(screen.queryByRole("button", { name: TO_PAGE })).toBeNull();
    expect(screen.getByRole("button", { name: "Apply" })).toBeTruthy();
  });
});

describe("edge cases: text made a new page instead", () => {
  it("keeps a Private page's text Private", () => {
    const page = asNewPage(adds({ private: true }))!;
    expect(page.input["private"]).toBe(true);
    expect(proposalTitle(page)).toBe("New page “What LLMs are” in your Private pages");
  });

  it("takes a title only from a plain first heading", () => {
    const title = (markdown: string) => asNewPage(adds({ markdown }))!.input["title"];
    expect(title("# LLMs ##\nWords")).toBe("LLMs");
    expect(title("\n\n### 会議メモ")).toBe("会議メモ");
    for (const none of ["Words\n\n# Later", "#LLMs", "# [LLMs](https://x.test)", "# **LLMs**", `# ${"x".repeat(201)}`, "- # LLMs"]) expect(title(none)).toBe("");
    expect(title(`# ${"x".repeat(200)}`)).toHaveLength(200);
    for (const [markdown, wanted] of [["# What's new!", "What's new!"], ["# Learn C#", "Learn C#"], ["# Room #1 #  ", "Room #1"], ["# ~~Old~~", ""], ["# Half * done", ""], ["#    Wide", "Wide"]] as const) expect(title(markdown)).toBe(wanted);
  });

  it("takes none from a first line with a # that is text, which the card shows as a heading's", () => {
    for (const [said, card] of [["# T \\#\n\nWords", "# T #\n\nWords"], ["\\# T\n\nWords", "# T\n\nWords"]] as const) {
      const added = adds({ markdown: card });
      expect(asNewPage({ ...added, input: { ...added.input, markdown: said } })).toMatchObject({ input: { title: "", markdown: said }, preview: { title: "", markdown: card } });
    }
  });

  it("reads a long first line fast", () => {
    const at = performance.now();
    for (const long of [`#${" ".repeat(4_000)}${"\\!".repeat(150)}`, `# ${"a ".repeat(5_000)}`, `# a${" ".repeat(20_000)}b`, `# ${"# ".repeat(5_000)}`, "\n ".repeat(20_000), `${" ".repeat(100_000)}a`]) asNewPage(adds({ markdown: `${long}x` }));
    expect(performance.now() - at).toBeLessThan(1_000);
  });

  it("keeps the heading on the card where the text that is applied keeps it", () => {
    const card = adds({ markdown: "# What's new!\n\nWords" });
    expect(asNewPage(card)).toMatchObject({ input: { title: "What's new!", markdown: "Words" }, preview: { title: "What's new!", markdown: "Words" } });
    // What comes after it keeps its place: spaces that mean code, and a first line of its own.
    expect(asNewPage(adds({ markdown: "# T\n\n    code\nmore" }))).toMatchObject({ input: { markdown: "    code\nmore" }, preview: { markdown: "    code\nmore" } });
    expect(asNewPage(adds({ markdown: "# T\n \n" }))).toMatchObject({ input: { title: "T", markdown: "# T\n \n" } });
    // Written with an escape, its heading isn't known for the title, so it stays in both.
    const escaped = "# What's new\\!\n\nWords";
    expect(asNewPage({ ...card, input: { ...card.input, markdown: escaped } })).toMatchObject({ input: { title: "What's new!", markdown: escaped }, preview: { markdown: "# What's new!\n\nWords" } });
  });

  it("tells the next question what the card became", async () => {
    const t = setup();
    t.send("Add words");
    t.line({ type: "proposal", proposal: adds() });
    await t.end();
    t.setApply(async () => ({ pageId: "p_new" }));
    fireEvent.click(screen.getByRole("button", { name: TO_PAGE }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    t.send("Thanks");
    expect(t.asked[1]!.messages[1]).toMatchObject({ proposals: [{ tool: "create_page", state: "applied", made: "p_new" }] });
  });
});

/** A new page under another, as the model proposed it. */
const under = (isPrivate = false): ChatProposal => ({ id: "pr_u", tool: "create_page", input: { parentId: "p_1", title: "LLMs", markdown: "Words" }, preview: { parent: { id: "p_1", title: "Plan" }, private: isPrivate, title: "LLMs", markdown: "Words" } });

describe("positive: a new page put at the top instead", () => {
  it("switches where the page goes, and back, and applies it where the card says", async () => {
    const t = setup();
    t.send("Add a page on LLMs");
    t.line({ type: "proposal", proposal: under() });
    await t.end();
    fireEvent.click(screen.getByRole("button", { name: "Put it at the top of the workspace instead" }));
    expect(screen.getByRole("region", { name: "Proposed: New page “LLMs” at the top of the workspace" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Put it in “Plan” instead" }));
    expect(screen.getByRole("region", { name: "Proposed: New page “LLMs” in “Plan”" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Put it at the top of the workspace instead" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied.map((a) => a.input)).toEqual([{ parentId: null, title: "LLMs", markdown: "Words", private: false, from: "p_1" }]);
  });
});

describe("negative: a new page put at the top instead", () => {
  it("isn't offered for a page already there, or another kind of card", () => {
    expect(atTop(atTop(under())!)).toBeNull();
    expect(atTop(EDIT)).toBeNull();
    expect(atTop(RENAME)).toBeNull();
  });
});

describe("edge cases: a new page put at the top instead", () => {
  it("keeps a page under a Private one Private, and says so", async () => {
    const t = setup();
    t.send("Add a page on LLMs");
    t.line({ type: "proposal", proposal: under(true) });
    await t.end();
    fireEvent.click(screen.getByRole("button", { name: "Put it at the top of your Private pages instead" }));
    expect(screen.getByRole("region", { name: "Proposed: New page “LLMs” in your Private pages" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied[0]!.input["private"]).toBe(true);
  });
});

describe("edge cases: a heading made the title", () => {
  it("is said once, whatever way each text writes it, and stays where it is all there is or didn't become the title", () => {
    const both = (markdown: string) => {
      const page = asNewPage(adds({ markdown }))!;
      return [page.input["title"], page.input["markdown"], (page.preview as { markdown: string }).markdown];
    };
    expect(both("\n# LLMs #\n\nWords\n\n# LLMs")).toEqual(["LLMs", "Words\n\n# LLMs", "Words\n\n# LLMs"]);
    expect(both("# LLMs")).toEqual(["LLMs", "# LLMs", "# LLMs"]);
    expect(both("# **LLMs**\n\nWords")).toEqual(["", "# **LLMs**\n\nWords", "# **LLMs**\n\nWords"]);
    // As the server shows it and as the model wrote it may differ: a heading that isn't the title is kept.
    const other = adds();
    expect(asNewPage({ ...other, input: { ...other.input, markdown: "## What *LLMs* are\n\nWords" } })!.input["markdown"]).toBe("## What *LLMs* are\n\nWords");
  });
});

/** A change for another page than the one that was open when it was asked for says so before Apply (decision 0145). */
describe("a change for a page that wasn't open", () => {
  const LLMS: ChatProposal = { id: "pr_l", tool: "edit_page", input: { pageId: "p_l", place: { from: "b" } }, preview: { page: { id: "p_l", title: "What are LLMs?" }, markdown: "Short", removed: "Long" } };
  const ROW: ChatProposal = { id: "pr_w", tool: "update_row", input: {}, preview: { database: { id: "p_db", title: "Tasks" }, row: { id: "p_row", title: "Ship it" }, title: null, cells: [] } };
  const WARNING = "Check the page: this is for “What are LLMs?”, not the page you had open when you asked.";
  const under = (id: string | null, text: string) => on({ id: "n", tool: "create_page", input: {}, preview: { parent: id === null ? null : { id, title: "Team Site" }, private: false, title: "New", markdown: "" } }, text);
  const shown = () => document.querySelector(".elsewhere")?.textContent ?? null;
  const on = (p: ChatProposal, text: string, pageId: string | null = "p_open") => elsewhere(p, { pageId, text });

  describe("positive", () => {
    it("is said on the card and with Apply, until it is applied", async () => {
      const t = setup();
      t.send("make this page shorter");
      t.line({ type: "proposal", proposal: LLMS });
      await t.end();
      expect(shown()).toBe(WARNING);
      const apply = screen.getByRole("button", { name: "Apply" });
      expect(document.getElementById(apply.getAttribute("aria-describedby")!)!.textContent).toBe(WARNING);
      fireEvent.click(apply);
      await screen.findByText(/Applied\./);
      expect(shown()).toBeNull();
    });

    it("is said for a new title, a page with none, a row and a new row", () => {
      expect(on(RENAME, "rename this page")).toBe("Untitled");
      expect(on(EDIT, "shorten it")).toBe("Plan");
      expect(on(ROW, "mark it done")).toBe("Ship it");
      expect(on({ ...ROW, tool: "create_row", preview: { ...ROW.preview, row: null } as ChatProposal["preview"] }, "add one")).toBe("Tasks");
      expect(under("p_x", "add a page under this one")).toBe("Team Site");
      // The database named, but not which of its rows.
      expect(on(ROW, "mark this done in Tasks")).toBe("Ship it");
    });
  });

  describe("negative", () => {
    it("isn't said for the open page, where none was open, or for a new page at the top or under the open one", async () => {
      const t = setup({ pageId: "p_l" });
      t.send("make this page shorter");
      t.line({ type: "proposal", proposal: LLMS });
      expect(shown()).toBeNull();
      expect(screen.getByRole("button", { name: "Apply" }).hasAttribute("aria-describedby")).toBe(false);
      await t.end();
      expect(on(LLMS, "shorten it", null)).toBeNull();
      expect([on(ROW, "mark it done", "p_db"), on(ROW, "mark it done", "p_row")]).toEqual([null, null]);
      expect([under(null, "add a page"), under("p_open", "add a page under this one"), under("p_x", "add a page under Team Site")]).toEqual([null, null, null]);
    });

    it("isn't said where the person named the page or the row, or the database a new row goes in", () => {
      for (const text of ["shorten What are LLMs?", "shorten “what are llms?”, please"]) expect(on(LLMS, text)).toBeNull();
      expect(on(EDIT, "Add a line to Plan.")).toBeNull();
      expect(on(ROW, "mark Ship it as done")).toBeNull();
      expect(on({ ...ROW, preview: { ...ROW.preview, row: null } as ChatProposal["preview"] }, "add one to Tasks")).toBeNull();
      const quoted = { ...EDIT, preview: { ...EDIT.preview, page: { id: "p_1", title: "Bob's Page" } } as ChatProposal["preview"] };
      expect(on(quoted, "shorten Bob’s Page")).toBeNull();
    });
  });

  describe("edge cases", () => {
    it("is still said where the words only look like the title", () => {
      const titled = (title: string) => ({ ...EDIT, preview: { ...EDIT.preview, page: { id: "p_1", title } } as ChatProposal["preview"] });
      const text = "make this page of planning notes shorter, Planner";
      for (const title of ["Page", "page", "Plan", "notes", "Notes", "s", " ", "planning note"]) expect(on(titled(title), text)).toBe(title.trim() || "Untitled");
      for (const said of ["shorten the Launch Plan page", "shorten the Plan B page"]) expect(on(titled("Plan"), said)).toBe("Plan");
      for (const said of ["Shorten Plan", "Hello. Shorten Plan", "ok\nShorten Plan", "the Launch one and Plan"]) expect(on(titled("Plan"), said)).toBeNull();
      // Without capitals, or without spaces between words.
      for (const [title, said] of [["2026", "shorten 2026"], ["会议记录", "缩短会议记录吧"], ["רשימה", "קצר את רשימה"]] as const) expect(on(titled(title), said)).toBeNull();
      expect(on(titled("会议记录"), "缩短这个页面")).toBe("会议记录");
      expect(on(titled("2026"), "shorten 20261")).toBe("2026");
      // Once inside a longer word, once on its own.
      expect(on(titled("Plan"), "Planner and Plan")).toBeNull();
      expect([on(titled("Bay"), "sort the eBay list"), on(titled("A"), "A shorter one, please")]).toEqual(["Bay", "A"]);
    });

    it("goes by the page open when it was asked, whatever is opened since, also one whose id wasn't sent", async () => {
      const t = setup({ privatePage: true, status: { ...READY, privateAsked: true } });
      t.send("make this page shorter");
      expect(t.asked[0]!.pageId).toBeNull();
      t.line({ type: "proposal", proposal: LLMS });
      await t.end();
      t.rerender({ pageId: "p_l" });
      expect(shown()).toBe(WARNING);
    });

    it("remembers who was named when a button asks again, and only then", async () => {
      const t = setup();
      t.send("shorten What are LLMs?");
      t.line({ type: "text", text: "Here is a shorter one." });
      await t.end();
      fireEvent.click(screen.getByRole("button", { name: "Ask for it as a change" }));
      t.line({ type: "proposal", proposal: LLMS });
      await t.end();
      expect(shown()).toBeNull();
      t.setApply(async () => Promise.reject(new ApiError(409, "changed")));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      fireEvent.click(await screen.findByRole("button", { name: "Ask again" }));
      t.line({ type: "proposal", proposal: { ...LLMS, id: "pr_l2" } });
      await t.end();
      expect(shown()).toBeNull();
      t.send("make this page shorter");
      t.line({ type: "proposal", proposal: { ...LLMS, id: "pr_l3" } });
      await t.end();
      expect(shown()).toBe(WARNING);
    });

    it("goes by the page of the question a button asks again, and sends that one, whatever is open by then", async () => {
      const t = setup({ pageId: "p_a" });
      t.send("make this page shorter");
      t.line({ type: "text", text: "Here is a shorter one." });
      await t.end();
      t.rerender({ pageId: "p_l" });
      fireEvent.click(screen.getByRole("button", { name: "Ask for it as a change" }));
      expect(t.asked.at(-1)!.pageId).toBe("p_a");
      t.line({ type: "proposal", proposal: LLMS });
      await t.end();
      expect(shown()).toBe(WARNING);
    });

    it("sends a Private page's id with a button that asks again only once that is allowed, whichever page is open", async () => {
      const held = { ...READY, privateAsked: true };
      const allowed = { ...held, privateAllowed: true };
      for (const [now, sent] of [
        [{ status: held }, null],
        [{ status: allowed }, "p_mine"],
        [{ status: held, pageId: "p_l", privatePage: false }, null],
        [{ status: allowed, pageId: "p_l", privatePage: false }, "p_mine"],
      ] as const) {
        const t = setup({ pageId: "p_mine", privatePage: true, status: held });
        t.send("make this page shorter");
        t.line({ type: "text", text: "Here is a shorter one." });
        await t.end();
        t.rerender(now);
        fireEvent.click(screen.getByRole("button", { name: "Ask for it as a change" }));
        expect(t.asked.map((a) => a.pageId)).toEqual([null, sent]);
        await t.end();
        cleanup();
      }
    });

    it("goes by the card's own question when an older card asks again", async () => {
      const t = setup();
      t.send("shorten What are LLMs?");
      t.line({ type: "proposal", proposal: LLMS });
      await t.end();
      t.send("thanks");
      t.line({ type: "text", text: "Any time." });
      await t.end();
      t.setApply(async () => Promise.reject(new ApiError(409, "changed")));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      fireEvent.click(await screen.findByRole("button", { name: "Ask again" }));
      t.line({ type: "proposal", proposal: { ...LLMS, id: "pr_l2" } });
      await t.end();
      expect(shown()).toBeNull();
    });

    it("stays after a failed Apply, and goes with Discard", async () => {
      const t = setup();
      t.send("make this page shorter");
      t.line({ type: "proposal", proposal: LLMS });
      await t.end();
      let fail!: (e: unknown) => void;
      t.setApply(() => new Promise((_, reject) => (fail = reject)));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      await screen.findByRole("button", { name: "Applying…" });
      expect(shown()).toBe(WARNING);
      await act(async () => fail(new ApiError(503, "away")));
      await screen.findByText("away");
      expect(shown()).toBe(WARNING);
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      expect(shown()).toBeNull();
    });
  });
});

describe("positive: titles for ids in answers", () => {
  const words = () => document.querySelector(".chat-text")!;

  it("shows the title the app has now, before the one a card or a page read told, which stand in where it has none", async () => {
    const t = setup({ titleOf: (id) => (id === "p_1" ? "Plan, renamed" : undefined) });
    t.send("Go on");
    t.line({ type: "cite", pageId: "p_read", title: "Read one" });
    t.line({ type: "proposal", proposal: EDIT });
    t.line({ type: "text", text: "Changed p_1 after p_read." });
    expect(words().textContent).toBe("Changed Plan, renamed after Read one.");
    fireEvent.click(within(words() as HTMLElement).getByRole("link", { name: "Read one" }));
    expect(t.calls).toEqual(["open p_read"]);
    t.rerender({ titleOf: () => undefined });
    expect(words().textContent).toBe("Changed Plan after Read one.");
    await t.end();
  });

  it("knows what every kind of card is about, and a page made from one", () => {
    const at = (proposal: ChatProposal, made: string | null = null) => ({ proposal, made, state: "open" as const, key: "k", problem: null, other: null });
    const page: ChatProposal = { id: "a", tool: "create_page", input: {}, preview: { parent: { id: "p_up", title: "Up" }, private: false, title: "New", markdown: "" } };
    const row: ChatProposal = { id: "b", tool: "update_row", input: {}, preview: { database: { id: "p_db", title: "Tasks" }, row: { id: "p_row", title: "Ship" }, title: null, cells: [] } };
    const table: ChatProposal = { id: "c", tool: "create_database", input: {}, preview: { parent: null, private: false, title: "People", table: { titleColumn: "Name", columns: [], rows: [], count: 0 } } };
    const entry = { role: "assistant" as const, text: "", step: null, cites: [], proposals: [at(page, "p_new"), at({ ...page, preview: { ...page.preview, parent: null } as ChatProposal["preview"] }), at(row), at(EDIT), at(table, "p_made")], problem: null, done: true };
    expect([...titlesIn([{ role: "user", text: "q" }, entry])]).toEqual([["p_up", "Up"], ["p_new", "New"], ["p_db", "Tasks"], ["p_row", "Ship"], ["p_1", "Plan"], ["p_made", "People"]]);
  });
});

describe("edge cases: an id still being written", () => {
  it("isn't shown until it is whole, and is what the model wrote when it goes back with the next question", async () => {
    const t = setup({ titleOf: (id) => (id === "p_1" ? "Plan" : undefined) });
    t.send("Go on");
    t.line({ type: "text", text: "It is under (p_" });
    expect(document.querySelector(".chat-text")!.textContent!.trimEnd()).toBe("It is under");
    t.line({ type: "text", text: "1)." });
    await t.end();
    expect(document.querySelector(".chat-text")!.textContent).toBe("It is under (Plan).");
    t.send("Thanks");
    expect(t.asked.at(-1)!.messages[1]!.text).toBe("It is under (p_1).");
  });
});

/** A proposal's id in an answer is told by whether its card is in that answer (decision 0144). */
describe("a proposal named by its id", () => {
  const id = "pr_d9f2790a-91cc-4390-b277-8da9e67549f8";
  const answers = () => [...document.querySelectorAll(".chat-text")].map((p) => p.textContent);

  it("positive and edge case: is the card below in its own answer, and the proposal in a later one", async () => {
    const t = setup();
    t.send("rename this");
    t.line({ type: "proposal", proposal: { ...RENAME, id } });
    t.line({ type: "text", text: `The proposal is **${id}**; please review it.` });
    await t.end();
    t.send("which one?");
    t.line({ type: "text", text: `I mean ${id}.` });
    await t.end();
    expect(answers()).toEqual(["The proposal is the card below; please review it.", "I mean the proposal."]);
  });

  it("negative: isn't a card where none came", async () => {
    const t = setup();
    t.send("rename this");
    t.line({ type: "text", text: `I made ${id}.` });
    await t.end();
    expect(answers()).toEqual(["I made the proposal."]);
  });
});

/** A sign that chat is working, from Send until the answer is finished (decision 0148). */
describe("while an answer is on its way", () => {
  const working = () => document.querySelector(".chat-working p")?.textContent ?? null;

  it("positive: says what it does from Send on, step by step, until the answer is finished", async () => {
    const told: boolean[] = [];
    const t = setup({ onWorking: (w) => told.push(w) });
    expect([working(), told]).toEqual([null, []]);
    t.send("Add a page");
    expect([working(), told]).toEqual(["Thinking…", [true]]);
    t.line({ type: "step", tool: "get_page" });
    expect(working()).toBe("Read a page. Thinking…");
    t.line({ type: "cite", pageId: "p_1", title: "Launch" });
    expect(working()).toBe("Read “Launch”. Thinking…");
    t.line({ type: "text", text: "I'll add it." });
    expect(working()).toBe("Working…");
    t.line({ type: "step", tool: "append_to_page" });
    expect(working()).toBe("Preparing a change…");
    t.line({ type: "proposal", proposal: EDIT });
    expect(working()).toBe("Finishing the answer…");
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect([working(), told]).toEqual([null, [true, false]]);
  });

  it("positive: is inside the conversation screen readers follow, and outside the answer marked busy", () => {
    const t = setup();
    t.send("Hi");
    const line = document.querySelector(".chat-working")!;
    expect(line.closest("[aria-live='polite']")).not.toBeNull();
    expect(line.closest("[aria-busy='true']")).toBeNull();
    expect(document.querySelector(".chat-answer")!.getAttribute("aria-busy")).toBe("true");
  });

  it("negative: goes with Stop, and with an answer that failed", async () => {
    const told: boolean[] = [];
    const t = setup({ onWorking: (w) => told.push(w) });
    t.send("One");
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await t.fail(new Error("aborted"));
    expect(working()).toBeNull();
    t.send("Two");
    expect(working()).toBe("Thinking…");
    await t.fail(new Error("offline"));
    expect([working(), told]).toEqual([null, [true, false, true, false]]);
  });

  it("negative: tells of the start once, whatever new function it is given, and of the end when the panel goes", () => {
    const first: boolean[] = [];
    const second: boolean[] = [];
    const t = setup({ onWorking: (w) => first.push(w) });
    t.send("One");
    t.rerender({ onWorking: (w) => second.push(w) });
    expect([first, second]).toEqual([[true], []]);
    cleanup();
    expect([first, second]).toEqual([[true], [false]]);
  });

  it("edge case: names a page without a title, starts the time again with each question, and does without anyone to tell", async () => {
    const t = setup();
    const from = Date.now();
    vi.useFakeTimers({ now: from, toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      t.send("One");
      t.line({ type: "step", tool: "get_page" });
      t.line({ type: "cite", pageId: "p_1", title: " " });
      expect(working()).toBe("Read “Untitled”. Thinking…");
      act(() => void vi.advanceTimersByTime(9_000));
      expect(working()).toBe("Read “Untitled”. Thinking…9s");
      await t.end();
      t.send("Two");
      expect(working()).toBe("Thinking…");
      act(() => void vi.advanceTimersByTime(6_000));
      expect(working()).toBe("Thinking…6s");
      await t.end();
    } finally {
      vi.useRealTimers();
    }
  });

  it("edge case: brings the line back into sight when the panel is opened again", async () => {
    const t = setup();
    const log = document.querySelector(".chat-log") as HTMLElement;
    t.send("One");
    // Out of sight, nothing in it has a height.
    let height = 0;
    Object.defineProperty(log, "scrollHeight", { get: () => height, configurable: true });
    t.rerender({ hidden: true });
    t.line({ type: "text", text: "A long answer" });
    expect(log.scrollTop).toBe(0);
    height = 800;
    t.rerender({ hidden: false });
    expect(log.scrollTop).toBe(800);
    await t.end();
  });

  it("edge case: keeps the line in sight when it grows, unless the person scrolled away", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    try {
      const t = setup();
      const log = document.querySelector(".chat-log") as HTMLElement;
      Object.defineProperty(log, "clientHeight", { value: 100, configurable: true });
      let height = 500;
      Object.defineProperty(log, "scrollHeight", { get: () => height, configurable: true });
      t.send("One");
      expect(log.scrollTop).toBe(500);
      height = 540;
      act(() => void vi.advanceTimersByTime(30_000));
      expect(log.scrollTop).toBe(540);
      await t.end();
      t.send("Two");
      log.scrollTop = 10;
      fireEvent.scroll(log);
      height = 580;
      act(() => void vi.advanceTimersByTime(30_000));
      expect(log.scrollTop).toBe(10);
      await t.end();
    } finally {
      vi.useRealTimers();
    }
  });
});

const PEOPLE: ChatProposal = {
  id: "pr_db",
  tool: "create_database",
  input: { parentId: "p_open", title: "People", csv: "Name,City\nAda,Oslo", hash: "h1" },
  preview: { parent: { id: "p_open", title: "Plan" }, private: false, title: "People", table: { titleColumn: "Name", columns: [{ name: "City", type: "text" }], rows: [{ title: "Ada", values: ["Oslo"] }], count: 1 } },
};
const people = () => within(screen.getByRole("region", { name: "Proposed: New database “People” in “Plan”" }));

describe("a new database", () => {
  const asked = async (text: string, proposal = PEOPLE) => {
    const t = setup();
    t.send(text);
    t.line({ type: "proposal", proposal });
    t.line({ type: "text", text: "Here it is." });
    t.line({ type: "done", stop: "end" });
    await t.end();
    return t;
  };

  it("positive: shows its table, is applied with what the server gave, and opens", async () => {
    const t = await asked("a table of people");
    expect(people().getByRole("table", { name: "1 row" })).toBeTruthy();
    expect(people().getByRole("cell", { name: "Oslo" })).toBeTruthy();
    t.setApply(async () => ({ pageId: "p_made" }));
    fireEvent.click(people().getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(people().getByText(/Applied/)).toBeTruthy());
    expect(t.applied).toMatchObject([{ tool: "create_database", input: PEOPLE.input }]);
    fireEvent.click(people().getByRole("link", { name: "Open it" }));
    expect(t.calls).toEqual(["open p_made"]);
    t.send("add Bo to it");
    expect(t.asked[1]!.messages[1]).toMatchObject({ proposals: [{ tool: "create_database", state: "applied", made: "p_made" }] });
  });

  it("positive: can be put at the top from its card, and back", async () => {
    await asked("a table of people");
    fireEvent.click(people().getByRole("button", { name: "Put it at the top of the workspace instead" }));
    const top = within(screen.getByRole("region", { name: "Proposed: New database “People” at the top of the workspace" }));
    fireEvent.click(top.getByRole("button", { name: "Put it in “Plan” instead" }));
    expect(people().getByRole("button", { name: "Apply" })).toBeTruthy();
  });

  it("positive: goes to the top as Private as it was", () => {
    const top = atTop(PEOPLE)!;
    expect(top.input).toEqual({ ...PEOPLE.input, parentId: null, private: false, from: "p_open" });
    expect(proposalTitle(top)).toBe("New database “People” at the top of the workspace");
    const mine = { ...PEOPLE, preview: { ...PEOPLE.preview, private: true } as ChatProposal["preview"] };
    expect(atTop(mine)!.input["private"]).toBe(true);
    expect(proposalTitle(mine)).toContain("in “Plan”");
    expect(proposalTitle(atTop(mine)!)).toBe("New database “People” in your Private pages");
  });

  it("negative: says the count is off, before and after Apply, and only where it is", async () => {
    await asked("a table of people. make 100 rows.");
    const said = people().getByText("You asked for 100 rows. This has 1.");
    expect(people().getByRole("button", { name: "Apply" }).getAttribute("aria-describedby")).toBe(said.id);
    fireEvent.click(people().getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(people().getByText(/Applied/)).toBeTruthy());
    expect(people().getByText("You asked for 100 rows. This has 1.")).toBeTruthy();
    cleanup();
    await asked("a table with 1 row");
    expect(people().queryByText(/You asked for/)).toBeNull();
  });

  it("negative: one the server would make differently now isn't made, and is asked for again", async () => {
    const t = await asked("a table of people. make 100 rows.");
    t.setApply(() => Promise.reject(new ApiError(409, "changed", "the table would be read differently now")));
    fireEvent.click(people().getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(people().getByText(/This table would now be made differently than it's shown, so nothing was made\. Asking again may bring different rows\./)).toBeTruthy());
    fireEvent.click(people().getByRole("button", { name: "Ask again" }));
    expect(t.asked[1]!.messages.at(-1)!.text).toBe("The database on that card couldn't be made as it was shown. Propose it again, with the same columns and as many rows.");
  });

  it("edge case: the length limit says what to ask for less of", async () => {
    const t = setup();
    t.send("a table of 200 rows");
    t.line({ type: "text", text: "Here" });
    t.line({ type: "done", stop: "limit" });
    await t.end();
    expect(screen.getByText("The answer reached its length limit. Ask for fewer rows or columns.")).toBeTruthy();
    t.send("write an essay");
    t.line({ type: "text", text: "Here" });
    t.line({ type: "done", stop: "limit" });
    await t.end();
    expect(screen.getByText("The answer reached its length limit.")).toBeTruthy();
  });
});

describe("asked for as a change, and still none", () => {
  it("negative: says what chat can change instead of offering the same button again, until the next question", async () => {
    const t = setup();
    const answered = async (text: string) => {
      t.line({ type: "text", text });
      t.line({ type: "done", stop: "end" });
      await t.end();
    };
    t.send("write it as a row");
    await answered("Ann, Oslo.");
    fireEvent.click(screen.getByRole("button", { name: "Ask for it as a change" }));
    expect(t.asked[1]!.messages.at(-1)!.text).toBe(ASK_FOR_CHANGE);
    await answered("I can't do that.");
    expect(screen.getByText("Chat couldn't make this change. It can make pages, databases and rows, and change pages and rows. It can't change a database's columns or views, or how things look.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask for it as a change" })).toBeNull();
    t.send("then write the text");
    await answered("Some text.");
    expect(screen.queryByText(/Chat couldn't make this change/)).toBeNull();
    expect(screen.getByRole("button", { name: "Ask for it as a change" })).toBeTruthy();
  });

  it("edge case: a card that did come is shown without it", async () => {
    const t = setup();
    t.send("a table");
    t.line({ type: "text", text: "| Name |" });
    t.line({ type: "done", stop: "end" });
    await t.end();
    fireEvent.click(screen.getByRole("button", { name: "Ask for it as a change" }));
    t.line({ type: "proposal", proposal: PEOPLE });
    t.line({ type: "text", text: "Proposed." });
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(people().getByRole("button", { name: "Apply" })).toBeTruthy();
    expect(screen.queryByText(/Chat couldn't make this change/)).toBeNull();
  });
});

describe("a server that is away", () => {
  const away = () => new ApiError(503, SERVER_AWAY);

  it("positive: a failed Apply says so and what to do, and the same press works once it is back", async () => {
    const t = setup();
    t.send("Rename it");
    t.line({ type: "proposal", proposal: RENAME });
    await t.end();
    t.setApply(async () => Promise.reject(away()));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const words = "The server can't be reached right now. Press Apply again in a minute: the change is only made once.";
    await waitFor(() => expect(screen.getByText(words)).toBeTruthy());
    t.setApply(async () => ({}));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.getByText(/^Applied\./)).toBeTruthy());
    expect(screen.queryByText(words)).toBeNull();
    expect(new Set(t.applied.map((a) => a.idempotencyKey)).size).toBe(1);
  });

  it("negative: a question that failed isn't told to press Apply, and a reason the server gave stays as it is", async () => {
    const t = setup();
    t.send("Hi");
    await t.fail(away());
    expect(screen.getByRole("alert").textContent).toBe("The server can't be reached right now. Ask again in a minute.");
    t.send("Hi");
    await t.fail(new ApiError(503, "AI is busy on this server: try again later", "budget"));
    expect(screen.getAllByRole("alert").at(-1)!.textContent).toBe("AI is busy on this server: try again later");
  });

  it("edge case: allowing Private pages says to try again", async () => {
    setup({ privatePage: true, status: { ...READY, privateAsked: true }, allowPrivate: async () => Promise.reject(away()) });
    fireEvent.click(screen.getByRole("button", { name: "Allow AI on my Private pages" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("The server can't be reached right now. Try again in a minute."));
  });
});

/** A press on something in the log is a click on it, whatever arrives before the release (decision 0171). */
describe("a card held still while it's pressed", () => {
  const point = (type: string, on: Element) => act(() => void on.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true })));
  const words = () => [...document.querySelectorAll(".chat-answer .chat-text")].at(-1)?.textContent ?? null;
  const button = (name: string) => screen.getByRole("button", { name });
  const pressed = (name: string) => {
    const t = setup();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    t.line({ type: "text", text: "I proposed" });
    point("pointerdown", button(name));
    t.line({ type: "text", text: " a change" });
    return t;
  };
  const click = (name: string) => {
    point("pointerup", button(name));
    fireEvent.click(button(name));
  };

  it("positive: words that come while Apply is pressed wait for its click, which applies the change", async () => {
    const t = pressed("Apply");
    expect(words()).toBe("I proposed");
    click("Apply");
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied).toHaveLength(1);
    expect(words()).toBe("I proposed a change");
    t.line({ type: "text", text: ", and that is all." });
    expect(words()).toBe("I proposed a change, and that is all.");
  });

  it("positive: what the working line says waits too, and so does what stands under the log", async () => {
    const t = setup({ status: { ...READY, privateAsked: true } });
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    t.line({ type: "private" });
    t.line({ type: "text", text: "I proposed" });
    const working = () => document.querySelector(".chat-working")?.textContent;
    const said = working();
    point("pointerdown", button("Apply"));
    t.line({ type: "step", tool: "search" });
    await t.end();
    expect([working(), document.querySelector(".chat-private")]).toEqual([said, null]);
    click("Apply");
    await waitFor(() => expect(document.querySelector(".chat-private")).toBeTruthy());
    expect([working(), t.applied.length]).toEqual([undefined, 1]);
  });

  it("negative: the second click of a double one does nothing to a card that came under it", async () => {
    const t = pressed("Apply");
    t.line({ type: "proposal", proposal: { ...EDIT, id: "pr_2", input: { ...EDIT.input, markdown: "Unread" } } });
    click("Apply");
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    for (const name of ["Apply", "Discard", "Make it a new page instead"]) {
      const there = screen.queryByRole("button", { name });
      if (there !== null) fireEvent.click(there, { detail: 2 });
    }
    expect(t.applied).toHaveLength(1);
    expect(screen.queryByText("Discarded.")).toBeNull();
    fireEvent.click(button("Apply"), { detail: 1 });
    await waitFor(() => expect(t.applied).toHaveLength(2));
  });

  it("positive: the same for Discard", async () => {
    pressed("Discard");
    expect(words()).toBe("I proposed");
    click("Discard");
    await waitFor(() => expect(screen.getByText("Discarded.")).toBeTruthy());
    expect(words()).toBe("I proposed a change");
  });

  it("negative: a press elsewhere, or a key, holds nothing back", async () => {
    const t = setup();
    t.send("Add a line");
    t.line({ type: "proposal", proposal: EDIT });
    point("pointerdown", t.box());
    t.line({ type: "text", text: "I proposed" });
    expect(words()).toBe("I proposed");
    // As Enter on the button does: a click, with no press before it.
    fireEvent.click(button("Apply"));
    t.line({ type: "text", text: " it" });
    expect(words()).toBe("I proposed it");
    await waitFor(() => expect(t.applied).toHaveLength(1));
  });

  it("negative: a press that scrolls the log instead lets go at once, and applies nothing", () => {
    const t = pressed("Apply");
    point("pointercancel", button("Apply"));
    expect(words()).toBe("I proposed a change");
    expect(t.applied).toEqual([]);
  });

  it("edge case: an answer that ends or fails during a press shows so after the click", async () => {
    for (const fails of [false, true]) {
      const t = pressed("Apply");
      if (fails) await t.fail(new Error("cut off"));
      else await t.end();
      expect([words(), screen.queryByRole("alert"), document.querySelector(".chat-working") === null]).toEqual(["I proposed", null, false]);
      click("Apply");
      await waitFor(() => expect(t.applied).toHaveLength(1));
      await waitFor(() => expect([words(), screen.queryByRole("alert") !== null, document.querySelector(".chat-working")]).toEqual(["I proposed a change", fails, null]));
      cleanup();
    }
  });

  it("edge case: the log doesn't scroll during a press, for words or for the line of a long wait, and does after it", async () => {
    vi.useFakeTimers();
    try {
      const t = setup();
      t.send("Add a line");
      t.line({ type: "proposal", proposal: EDIT });
      const log = document.querySelector(".chat-log") as HTMLElement;
      let height = 500;
      Object.defineProperty(log, "scrollHeight", { get: () => height, configurable: true });
      t.line({ type: "text", text: "I proposed" });
      expect(log.scrollTop).toBe(500);
      point("pointerdown", button("Apply"));
      height = 700;
      t.line({ type: "text", text: " a change" });
      act(() => void vi.advanceTimersByTime(60_000));
      expect(screen.getByText(/Still working/)).toBeTruthy();
      expect(log.scrollTop).toBe(500);
      point("pointerup", button("Apply"));
      act(() => void vi.advanceTimersByTime(400));
      expect([log.scrollTop, words()]).toEqual([700, "I proposed a change"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("asked for what chat has no tool for", () => {
  const CANT = /Chat couldn't make this change\. .* or how things look\./;
  const answered = async (asked: string, text: string) => {
    const t = setup();
    t.send(asked);
    t.line({ type: "text", text });
    t.line({ type: "done", stop: "end" });
    await t.end();
  };
  it("positive: says what chat can change, with no button that would come to the same", async () => {
    await answered("right justify the numbers in the monthly spend column", "I can't change how a column looks.");
    expect(screen.getByText(CANT)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask for it as a change" })).toBeNull();
  });
  it("negative: still offers the button for what chat can do, and denies an answer that says it did it", async () => {
    await answered("create a table with columns for name and city", "| Name | City |");
    expect(screen.queryByText(CANT)).toBeNull();
    expect(screen.getByRole("button", { name: "Ask for it as a change" })).toBeTruthy();
    cleanup();
    await answered("add a column to this database", "I added a column to the database.");
    expect(screen.queryByText(CANT)).toBeNull();
    expect(screen.getByText(WHATEVER)).toBeTruthy();
  });
});

/** A page proposed with others inside it (decision 0173). */
const newPage = (id: string, title: string, under: ChatProposal | null = null, isPrivate = false): ChatProposal => ({
  id, tool: "create_page",
  input: { parentId: null, ...(under === null ? {} : { under: under.id }), title, markdown: `On ${title}`, ...(isPrivate ? { private: true } : {}) },
  preview: { parent: under === null ? null : { id: under.id, title: proposalPage(under) }, private: isPrivate, title, markdown: `On ${title}` },
});
const proposalPage = (p: ChatProposal) => String(p.input["title"]);
const ANIMALS = newPage("pr_a", "Animals");
const CATS = newPage("pr_c", "Cats", ANIMALS);
const DOGS = newPage("pr_d", "Dogs", ANIMALS);
const KITTENS = newPage("pr_k", "Kittens", CATS);
const page = (title: string) => within(screen.getByRole("region", { name: new RegExp(`^Proposed: New page “${title}”`) }));
const applyOf = (title: string) => page(title).getByRole<HTMLButtonElement>("button", { name: "Apply" });
async function family(proposals: ChatProposal[] = [ANIMALS, CATS, DOGS, KITTENS], over: Partial<ChatPanelProps> = {}) {
  const t = setup(over);
  // The page's id is its title: p_Animals.
  t.setApply(async () => ({ pageId: `p_${String(t.applied.at(-1)!.input["title"])}` }));
  t.send("a page on animals with pages in it");
  for (const proposal of proposals) t.line({ type: "proposal", proposal });
  return t;
}
const sent = (t: Awaited<ReturnType<typeof family>>) => t.applied.map((a) => [a.input["title"], a.input["parentId"]]);

describe("positive: a page and the pages inside it", () => {
  it("applies them all from the outer one's card, each under the page just made", async () => {
    const t = await family();
    await t.end();
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 4 pages" }));
    await waitFor(() => expect(screen.getAllByText(/Applied\./)).toHaveLength(4));
    expect(sent(t)).toEqual([["Animals", null], ["Cats", "p_Animals"], ["Dogs", "p_Animals"], ["Kittens", "p_Cats"]]);
    expect(t.applied.every((a) => !("under" in a.input))).toBe(true);
    expect(new Set(t.applied.map((a) => a.idempotencyKey)).size).toBe(4);
  });

  it("applies one at a time too: one inside waits for the page above, then goes under it", async () => {
    const t = await family();
    await t.end();
    expect(applyOf("Cats").disabled).toBe(true);
    expect(page("Cats").getByText("This goes inside “Animals”: apply that one first.")).toBeTruthy();
    fireEvent.click(applyOf("Animals"));
    await waitFor(() => expect(applyOf("Cats").disabled).toBe(false));
    expect(page("Cats").queryByText(/apply that one first/)).toBeNull();
    fireEvent.click(page("Cats").getByRole("button", { name: "Apply all 2 pages" }));
    await waitFor(() => expect(screen.getAllByText(/Applied\./)).toHaveLength(3));
    expect(sent(t)).toEqual([["Animals", null], ["Cats", "p_Animals"], ["Kittens", "p_Cats"]]);
    expect(applyOf("Dogs").disabled).toBe(false);
  });
});

describe("negative: a page and the pages inside it", () => {
  it("makes none inside a page that couldn't be made, and the same button tries again with the same keys", async () => {
    const t = await family();
    t.setApply(async () => Promise.reject(new ApiError(500, "no")));
    await t.end();
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 4 pages" }));
    await waitFor(() => expect(page("Animals").getByRole("alert")).toBeTruthy());
    expect(t.applied).toHaveLength(1);
    expect(applyOf("Cats").disabled).toBe(true);
    t.setApply(async () => ({ pageId: `p_${String(t.applied.at(-1)!.input["title"])}` }));
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 4 pages" }));
    await waitFor(() => expect(screen.getAllByText(/Applied\./)).toHaveLength(4));
    expect(t.applied[1]!.idempotencyKey).toBe(t.applied[0]!.idempotencyKey);
  });

  it("goes on past one inside that couldn't be made, leaving only what is inside that one", async () => {
    const t = await family();
    t.setApply(async () => {
      const title = String(t.applied.at(-1)!.input["title"]);
      if (title === "Cats") throw new ApiError(500, "no");
      return { pageId: `p_${title}` };
    });
    await t.end();
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 4 pages" }));
    await waitFor(() => expect(screen.getAllByText(/Applied\./)).toHaveLength(2));
    expect(sent(t).map(([title]) => title)).toEqual(["Animals", "Cats", "Dogs"]);
    expect(page("Kittens").getByText("This goes inside “Cats”: apply that one first.")).toBeTruthy();
    t.setApply(async () => ({ pageId: "p_x" }));
    fireEvent.click(applyOf("Cats"));
    await waitFor(() => expect(applyOf("Kittens").disabled).toBe(false));
    // Tried again as the same request: the same key and the same page above.
    expect(t.applied[3]).toEqual(t.applied[1]);
  });

  it("says when the page above won't be made, and one inside can go at the top instead", async () => {
    const t = await family();
    await t.end();
    fireEvent.click(page("Animals").getByRole("button", { name: "Discard" }));
    expect(page("Cats").getByText("This was to go inside “Animals”, which isn't being made.")).toBeTruthy();
    expect(applyOf("Cats").disabled).toBe(true);
    fireEvent.click(page("Cats").getByRole("button", { name: "Put it at the top of the workspace instead" }));
    fireEvent.click(applyOf("Cats"));
    await waitFor(() => expect(screen.getByText(/Applied\./)).toBeTruthy());
    expect(t.applied[0]!.input).toEqual({ parentId: null, title: "Cats", markdown: "On Cats", private: false });
  });
});

describe("edge cases: a page and the pages inside it", () => {
  it("offers them all only once the answer is done, and not for a page with none left inside", async () => {
    const t = await family([ANIMALS, CATS]);
    expect(page("Animals").queryByRole("button", { name: /Apply all/ })).toBeNull();
    await t.end();
    expect(page("Animals").getByRole("button", { name: "Apply all 2 pages" })).toBeTruthy();
    expect(page("Cats").queryByRole("button", { name: /Apply all/ })).toBeNull();
    fireEvent.click(page("Cats").getByRole("button", { name: "Discard" }));
    expect(page("Animals").queryByRole("button", { name: /Apply all/ })).toBeNull();
  });

  it("leaves out one that was discarded, and what is inside it", async () => {
    const t = await family();
    await t.end();
    fireEvent.click(page("Cats").getByRole("button", { name: "Discard" }));
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 2 pages" }));
    await waitFor(() => expect(screen.getAllByText(/Applied\./)).toHaveLength(2));
    expect(sent(t)).toEqual([["Animals", null], ["Dogs", "p_Animals"]]);
  });

  it("can't be pressed twice while they are made, and the second click of a double one does nothing", async () => {
    const t = await family([ANIMALS, CATS]);
    let made: (() => void) | null = null;
    t.setApply(() => new Promise((resolve) => (made = () => resolve({ pageId: "p_x" }))));
    await t.end();
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 2 pages" }), { detail: 2 });
    expect(t.applied).toEqual([]);
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 2 pages" }));
    expect(screen.getAllByRole<HTMLButtonElement>("button", { name: "Applying…" }).map((b) => b.disabled)).toEqual([true, true]);
    expect(screen.queryByRole("button", { name: /Apply all/ })).toBeNull();
    await act(async () => made!());
    await act(async () => made!());
    expect(t.applied).toHaveLength(2);
  });

  it("isn't said to be for another page than the open one, and stays Private at the top", async () => {
    const mine = newPage("pr_m", "Mine", null, true);
    const t = await family([mine, newPage("pr_n", "Deeper", mine, true)]);
    await t.end();
    expect(screen.queryByText(/Check the page/)).toBeNull();
    fireEvent.click(page("Deeper").getByRole("button", { name: "Put it at the top of your Private pages instead" }));
    fireEvent.click(applyOf("Deeper"));
    await waitFor(() => expect(t.applied).toHaveLength(1));
    expect(t.applied[0]!.input["private"]).toBe(true);
  });

  it("goes back with the next question as it was applied, under the page made", async () => {
    const t = await family([ANIMALS, CATS]);
    await t.end();
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 2 pages" }));
    await waitFor(() => expect(screen.getAllByText(/Applied\./)).toHaveLength(2));
    t.send("thanks");
    expect(t.asked[1]!.messages[1]!.proposals).toMatchObject([{ made: "p_Animals", state: "applied" }, { made: "p_Cats", input: { parentId: "p_Animals" } }]);
    await t.end();
  });
});

describe("edge cases: cards inside another, as they are applied", () => {
  it("never say they are for another page than the open one, being applied or refused, and the focus stays in the card", async () => {
    const t = setup();
    t.setApply(async () => {
      if (t.applied.length > 1) throw new ApiError(500, "no");
      return { pageId: "p_made" };
    });
    // Named otherwise than it was asked for, so only where it goes tells.
    t.send("write me something on pets");
    for (const proposal of [ANIMALS, CATS]) t.line({ type: "proposal", proposal });
    await t.end();
    const all = page("Animals").getByRole("button", { name: "Apply all 2 pages" });
    all.focus();
    fireEvent.click(all);
    expect(document.activeElement).toBe(screen.getByRole("region", { name: /^Proposed: New page “Animals”/ }));
    expect(page("Cats").getByRole("button", { name: "Applying…" }).getAttribute("aria-describedby")).toBeNull();
    await waitFor(() => expect(page("Cats").getByRole("alert")).toBeTruthy());
    expect(t.applied[1]!.input["parentId"]).toBe("p_made");
    expect(screen.queryByText(/Check the page/)).toBeNull();
  });
});

describe("the short id of a proposed page, in an answer's words", () => {
  it("is known for a card only where the answer has that many new pages", async () => {
    const t = await family([ANIMALS, CATS]);
    t.line({ type: "text", text: "See [Animals](fw-page:pr_1), pr_2 and pr_3, pr_0." });
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(document.querySelector(".chat-answer .chat-text")!.textContent).toBe("See Animals, the card below and pr_3, pr_0.");
  });
});

describe("a page chat called Private that others will see", () => {
  const SAID = { ...CATS, preview: { ...CATS.preview, saidPrivate: true } } as ChatProposal;
  const OWN = "Chat called this page Private, but others will see it here.";
  const WITHIN = "Chat called a page inside this one Private, but others will see it here.";
  it("positive: says so on its card, and on the card whose Apply all would make it", async () => {
    const t = await family([ANIMALS, SAID, DOGS]);
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(applyOf("Cats").getAttribute("aria-describedby")!.split(" ").map((id) => document.getElementById(id)!.textContent)).toContain(OWN);
    const all = page("Animals").getByRole("button", { name: "Apply all 3 pages" });
    expect(document.getElementById(all.getAttribute("aria-describedby")!)!.textContent).toBe(WITHIN);
    expect(page("Dogs").queryByText(OWN)).toBeNull();
  });
  it("negative: says nothing where no page was called so, or where it is Private", async () => {
    await family([ANIMALS, CATS, { ...newPage("pr_m", "Mine"), preview: { ...newPage("pr_m", "Mine").preview, private: true, saidPrivate: true } } as ChatProposal]);
    expect(screen.queryByText(OWN)).toBeNull();
    expect(screen.queryByText(WITHIN)).toBeNull();
  });
  it("edge case: is gone once the page is discarded", async () => {
    await family([ANIMALS, SAID]);
    fireEvent.click(page("Cats").getByRole("button", { name: "Discard" }));
    expect(screen.queryByText(OWN)).toBeNull();
    expect(screen.queryByText(WITHIN)).toBeNull();
  });
});

describe("a database inside a page of the same answer (decision 0182)", () => {
  const COSTS: ChatProposal = { ...PEOPLE, id: "pr_t", input: { parentId: null, under: ANIMALS.id, title: "Costs", csv: "Name,City\nAda,Oslo", hash: "h1" }, preview: { ...PEOPLE.preview, title: "Costs", parent: { id: ANIMALS.id, title: "Animals" } } as ChatProposal["preview"] };
  const costs = () => within(screen.getByRole("region", { name: "Proposed: New database “Costs” in “Animals”" }));

  it("positive: is made with the page and what else goes inside, by a button that doesn't call it a page", async () => {
    const t = await family([ANIMALS, CATS, COSTS]);
    await t.end();
    expect(page("Animals").queryByRole("button", { name: /pages$/ })).toBeNull();
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 3" }));
    await waitFor(() => expect(screen.getAllByText(/Applied\./)).toHaveLength(3));
    expect(t.applied.map((a) => a.tool)).toEqual(["create_page", "create_page", "create_database"]);
    expect(t.applied[2]!.input).toEqual({ parentId: "p_Animals", title: "Costs", csv: "Name,City\nAda,Oslo", hash: "h1" });
  });

  it("negative: waits for its page, and isn't made where that couldn't be", async () => {
    const t = await family([ANIMALS, COSTS]);
    t.setApply(async () => Promise.reject(new ApiError(500, "no")));
    await t.end();
    expect(costs().getByRole<HTMLButtonElement>("button", { name: "Apply" }).disabled).toBe(true);
    expect(costs().getByText("This goes inside “Animals”: apply that one first.")).toBeTruthy();
    fireEvent.click(page("Animals").getByRole("button", { name: "Apply all 2" }));
    await waitFor(() => expect(page("Animals").getByRole("alert")).toBeTruthy());
    expect(t.applied).toHaveLength(1);
    // Open again, and still to be made with the page.
    expect(costs().queryByRole("alert")).toBeNull();
    expect(costs().getByRole<HTMLButtonElement>("button", { name: "Discard" }).disabled).toBe(false);
    expect(page("Animals").getByRole("button", { name: "Apply all 2" })).toBeTruthy();
  });

  it("edge case: once the page is made, it is applied under it alone", async () => {
    const t = await family([ANIMALS, COSTS]);
    await t.end();
    fireEvent.click(applyOf("Animals"));
    const apply = () => costs().getByRole<HTMLButtonElement>("button", { name: "Apply" });
    await waitFor(() => expect(apply().disabled).toBe(false));
    fireEvent.click(apply());
    await waitFor(() => expect(sent(t)).toEqual([["Animals", null], ["Costs", "p_Animals"]]));
  });
});

describe("an answer asked for again twice (decision 0182)", () => {
  it("edge case: still puts the first answer back", async () => {
    for (const cut of [false, true]) {
      const t = setup();
      t.send("add the incomes");
      t.line({ type: "text", text: "I added a row." });
      t.line({ type: "restart", claim: "again" });
      t.line({ type: "text", text: "Trying." });
      t.line({ type: "step", tool: "create_page" });
      t.line({ type: "text", text: "I created a page." });
      t.line({ type: "restart", claim: "again" });
      if (cut) await t.fail(new Error("cut off"));
      else {
        t.line({ type: "restart", claim: "back" });
        t.line({ type: "text", text: "I added a row." });
        t.line({ type: "done", stop: "end" });
        await t.end();
      }
      expect(document.querySelector(".chat-answer .chat-text")!.textContent).toBe("I added a row.");
      cleanup();
    }
  });
});

describe("tools named in an answer (decision 0188)", () => {
  it("go, but not where the person asked about tools", async () => {
    for (const [asked, shown] of [["How many tasks has Dana?", "Dana has 5 tasks."], ["Which tools can my AI app use?", "Dana has 5 tasks (get_rows)."]] as const) {
      const t = setup();
      t.send(asked);
      t.line({ type: "text", text: "Dana has 5 tasks (get_rows)." });
      t.line({ type: "done", stop: "end" });
      await t.end();
      expect(document.querySelector(".chat-answer .chat-text")!.textContent, asked).toBe(shown);
      cleanup();
    }
  });

  it("negative: nor where they asked about tools earlier in the conversation", async () => {
    const t = setup();
    for (const [asked, text] of [["What can my AI app do over MCP?", "It can read."], ["How do I count rows with it?", "Count them using summarize_rows."]] as const) {
      t.send(asked);
      t.line({ type: "text", text });
      t.line({ type: "done", stop: "end" });
      await t.end();
    }
    expect([...document.querySelectorAll(".chat-answer .chat-text")].at(-1)!.textContent).toBe("Count them using summarize_rows.");
  });

  it("edge case: thoughts taken back before a step leave what was said in earlier rounds", async () => {
    const t = setup();
    t.send("how long do refunds take?");
    t.line({ type: "text", text: "I'll look." });
    t.line({ type: "step", tool: "search" });
    t.line({ type: "text", text: "The user asks about refunds." });
    t.line({ type: "restart" });
    t.line({ type: "step", tool: "get_page" });
    t.line({ type: "text", text: "They take 14 days." });
    t.line({ type: "done", stop: "end" });
    await t.end();
    expect(document.querySelector(".chat-answer .chat-text")!.textContent).toBe("I'll look.\n\nThey take 14 days.");
  });
});

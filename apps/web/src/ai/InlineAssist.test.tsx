// @vitest-environment happy-dom
import { jsonToYDoc } from "@workspace/editor";
import { editingExtensions, mountEditor } from "@workspace/editor/tiptap";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type AiStatus, type InlineLine, type InlineRequest } from "../workspace/api.ts";
import { InlineAssist, type InlineAssistProps } from "./InlineAssist.tsx";

/** Inline assist in the page (M6 PR 1): the selection toolbar, the panel, streaming, Accept, and its refusals. */
const editors: Array<ReturnType<typeof mountEditor>> = [];
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const para = (text: string) => ({ type: "paragraph", attrs: { id: null }, content: text === "" ? [] : [{ type: "text", text }] });
function editorOf(...texts: string[]) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = mountEditor({ element, ydoc: jsonToYDoc({ type: "doc", content: texts.map(para) }), extensions: editingExtensions({ ai: () => true }) });
  editors.push(editor);
  return editor;
}
const ON: AiStatus = { available: true, reason: null, where: "Answers by Claude, through Studio's managed AI", privateAsked: false, privateAllowed: false, mcpEnabled: false };

/** A provider that answers with `lines`, recording what it was asked; `hold` keeps the answer open until released. */
function answering(lines: InlineLine[], hold = false) {
  const asked: InlineRequest[] = [];
  const signals: AbortSignal[] = [];
  let release = () => {};
  const ask: InlineAssistProps["ask"] = async (request, signal, onLine) => {
    asked.push(request);
    signals.push(signal);
    if (hold) {
      onLine(lines[0]!);
      await new Promise<void>((resolve) => (release = resolve));
      for (const l of lines.slice(1)) onLine(l);
      return;
    }
    for (const l of lines) onLine(l);
  };
  return { ask, asked, signals, release: () => release() };
}

function setup(editor: ReturnType<typeof editorOf>, over: Partial<InlineAssistProps> = {}) {
  const props: InlineAssistProps = { editor, pageId: "p_1", title: "Doc", status: ON, online: true, privatePage: false, ask: answering([]).ask, allowPrivate: async () => {}, ...over };
  return render(<InlineAssist {...props} />);
}
/** Selects `text` in the page, with the page focused, as a person would. */
function select(editor: ReturnType<typeof editorOf>, text: string) {
  let from = -1;
  editor.state.doc.descendants((node, pos) => {
    if (from === -1 && node.isText && node.text!.includes(text)) from = pos + node.text!.indexOf(text);
    return from === -1;
  });
  act(() => {
    editor.commands.setTextSelection({ from, to: from + text.length });
    editor.emit("focus", { editor, event: new FocusEvent("focus"), transaction: editor.state.tr });
  });
}
const button = (name: string) => screen.getByRole("button", { name });

describe("positive", () => {
  it("offers Ask AI and Comment beside a selection, and streams an answer that Accept puts in", async () => {
    const editor = editorOf("Teh fox jumps.");
    const provider = answering([{ type: "text", text: "The " }, { type: "text", text: "fox" }, { type: "done", stop: "end" }]);
    let commented = 0;
    setup(editor, { ask: provider.ask, onComment: () => commented++ });
    select(editor, "Teh fox");
    expect(screen.getByRole("toolbar", { name: "Selected text" })).toBeTruthy();
    fireEvent.click(button("Comment"));
    expect(commented).toBe(1);
    fireEvent.click(button("Ask AI"));
    expect(screen.getByText("Answers by Claude, through Studio's managed AI")).toBeTruthy();
    fireEvent.click(button("Improve writing"));
    await screen.findByText("The fox");
    expect(provider.asked).toEqual([{ pageId: "p_1", action: "improve", selection: "Teh fox", title: "Doc", before: "", after: " jumps." }]);
    fireEvent.click(button("Accept"));
    expect(editor.state.doc.textContent).toBe("The fox jumps.");
    expect(screen.queryByRole("region", { name: "Ask AI" })).toBeNull();
  });

  it("sends the language for a translation and the person's own instruction", async () => {
    const editor = editorOf("Hello there.");
    const provider = answering([{ type: "text", text: "Hola." }, { type: "done", stop: "end" }]);
    setup(editor, { ask: provider.ask });
    select(editor, "Hello there.");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Translate to…"));
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "Spanish" } });
    fireEvent.click(button("Ask"));
    await screen.findByText("Hola.");
    fireEvent.click(button("Discard"));
    expect(editor.state.doc.textContent).toBe("Hello there.");
    select(editor, "Hello there.");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Your own instruction…"));
    fireEvent.change(screen.getByLabelText("What should AI do with the selection?"), { target: { value: "Make it louder" } });
    fireEvent.click(button("Ask"));
    await screen.findByText("Hola.");
    expect(provider.asked.map((r) => [r.action, r.language, r.instruction])).toEqual([
      ["translate", "Spanish", undefined],
      ["custom", undefined, "Make it louder"],
    ]);
  });

  it("puts a summary below the selection and says so", async () => {
    const editor = editorOf("A long paragraph here.");
    setup(editor, { ask: answering([{ type: "text", text: "Short." }, { type: "done", stop: "end" }]).ask });
    select(editor, "long paragraph");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Summarize"));
    fireEvent.click(await screen.findByRole("button", { name: "Add below" }));
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(1).textContent).toBe("Short.");
    expect(screen.getByRole("status").textContent).toContain("Added below the selection.");
  });

  it("/ai on an empty line asks about the text above", async () => {
    const editor = editorOf("Notes to continue.", "");
    const provider = answering([{ type: "text", text: "More." }, { type: "done", stop: "end" }]);
    setup(editor, { ask: provider.ask });
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.insertContent("/ai");
    });
    // Enter on the highlighted Ask AI, as a person would.
    act(() => void editor.view.someProp("handleKeyDown", (f) => f(editor.view, new KeyboardEvent("keydown", { key: "Enter" }))));
    await screen.findByRole("region", { name: "Ask AI" });
    expect(editor.state.doc.lastChild!.textContent).toBe("");
    fireEvent.click(button("Continue writing"));
    await screen.findByText("More.");
    expect(provider.asked[0]!.selection).toBe("Notes to continue.");
  });
});

describe("negative", () => {
  it("shows a refusal before the answer starts, and a line that ended it", async () => {
    const editor = editorOf("Some text.");
    let fail: unknown = new ApiError(429, "this workspace has reached its AI limit for the month", "cap");
    setup(editor, {
      ask: async (_r, _s, onLine) => {
        if (fail !== null) throw fail;
        onLine({ type: "text", text: "Half" });
        onLine({ type: "error", code: "unavailable", message: "the answer couldn't be finished: try again" });
      },
    });
    select(editor, "Some text.");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    expect((await screen.findByRole("alert")).textContent).toBe("this workspace has reached its AI limit for the month");
    fail = new ApiError(0, "can't reach the server");
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("AI needs a connection. Try again once you're online."));
    fail = null;
    fireEvent.click(button("Try again"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("the answer couldn't be finished: try again"));
    expect(screen.getByText("Half")).toBeTruthy();
  });

  it("has no AI where it's off, a guest's, or offline, and no Accept for a refusal", async () => {
    const editor = editorOf("Some text.");
    const view = setup(editor, { status: { ...ON, available: false, reason: "off" } });
    select(editor, "Some");
    // Formatting still, but no Ask AI.
    expect(screen.getByRole("button", { name: "Bold" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask AI" })).toBeNull();
    view.rerender(<InlineAssist editor={editor} pageId="p_1" title="Doc" status={ON} online={false} privatePage={false} ask={answering([{ type: "done", stop: "refusal" }]).ask} allowPrivate={async () => {}} />);
    expect((button("Ask AI") as HTMLButtonElement).disabled).toBe(true);
    view.rerender(<InlineAssist editor={editor} pageId="p_1" title="Doc" status={ON} online={true} privatePage={false} ask={answering([{ type: "done", stop: "refusal" }]).ask} allowPrivate={async () => {}} />);
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await screen.findByText("AI declined to answer this.");
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it("asks a Private page's owner before sending from it, where admins chose where requests go", async () => {
    const editor = editorOf("My private notes.");
    let allowed = 0;
    setup(editor, { privatePage: true, status: { ...ON, privateAsked: true }, allowPrivate: async () => void allowed++ });
    select(editor, "private");
    fireEvent.click(button("Ask AI"));
    expect(screen.getByText(/one of your Private pages/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Improve writing" })).toBeNull();
    fireEvent.click(button("Allow AI on my Private pages"));
    await waitFor(() => expect(allowed).toBe(1));
  });

  it("says when allowing Private pages didn't work", async () => {
    const editor = editorOf("My private notes.");
    setup(editor, {
      privatePage: true,
      status: { ...ON, privateAsked: true },
      allowPrivate: async () => {
        throw new ApiError(0, "can't reach the server");
      },
    });
    select(editor, "private");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Allow AI on my Private pages"));
    expect((await screen.findByRole("alert")).textContent).toBe("AI needs a connection. Try again once you're online.");
  });
});

describe("edge cases", () => {
  it("follows the browser's own sense of being online when not told, as the workspace leaves it to", () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const editor = editorOf("Some text.");
    setup(editor, { online: undefined });
    select(editor, "Some");
    expect((button("Ask AI") as HTMLButtonElement).disabled).toBe(true);
    online.mockReturnValue(true);
    act(() => void dispatchEvent(new Event("online")));
    expect((button("Ask AI") as HTMLButtonElement).disabled).toBe(false);
    online.mockReturnValue(false);
    act(() => void dispatchEvent(new Event("offline")));
    expect((button("Ask AI") as HTMLButtonElement).disabled).toBe(true);
  });

  it("Stop ends the answer at the provider and keeps what came", async () => {
    const editor = editorOf("Some text.");
    const provider = answering([{ type: "text", text: "Part" }, { type: "done", stop: "end" }], true);
    setup(editor, { ask: provider.ask });
    select(editor, "Some text.");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await screen.findByText("Part");
    fireEvent.click(button("Stop"));
    expect(provider.signals[0]!.aborted).toBe(true);
    expect(screen.getByText("The answer stopped before its end.")).toBeTruthy();
    provider.release();
    expect(button("Accept")).toBeTruthy();
  });

  it("an answer that ends without saying so is a failure, and closing stops a running one", async () => {
    const editor = editorOf("Some text.");
    setup(editor, { ask: async (_r, _s, onLine) => onLine({ type: "text", text: "Cut" }) });
    select(editor, "Some text.");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    expect((await screen.findByRole("alert")).textContent).toBe("the answer stopped before it was finished: try again");
    // What came is shown, but a cut-short answer can't be put in: only tried again or discarded.
    expect(screen.getByText("Cut")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(button("Try again")).toBeTruthy();
    cleanup();
    const held = answering([{ type: "text", text: "x" }], true);
    setup(editor, { ask: held.ask });
    select(editor, "Some text.");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await screen.findByText("x");
    // Escape closes the panel while it streams, stopping the answer.
    fireEvent.keyDown(screen.getByRole("region", { name: "Ask AI" }), { key: "Escape" });
    expect(held.signals[0]!.aborted).toBe(true);
    expect(screen.queryByRole("region", { name: "Ask AI" })).toBeNull();
    // And leaving the page stops one too.
    select(editor, "Some text.");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await waitFor(() => expect(held.signals).toHaveLength(2));
    cleanup();
    expect(held.signals[1]!.aborted).toBe(true);
  });

  it("text changed while the answer streamed gets the answer below it, with the reason", async () => {
    const editor = editorOf("Teh fox jumps.");
    const provider = answering([{ type: "text", text: "The fox" }, { type: "done", stop: "end" }], true);
    setup(editor, { ask: provider.ask });
    select(editor, "Teh fox");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await screen.findByText("The fox");
    // Someone else changes the selected words meanwhile.
    act(() => void editor.view.dispatch(editor.state.tr.insertText("X", 3)));
    await act(async () => provider.release());
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    expect(editor.state.doc.child(0).textContent).toBe("TeXh fox jumps.");
    expect(editor.state.doc.child(1).textContent).toBe("The fox");
    expect(screen.getByRole("status").textContent).toMatch(/changed while the answer was written/);
  });

  it("a selection over the limit says so, and the toolbar hides when the page loses focus", () => {
    const editor = editorOf("x".repeat(20_001));
    setup(editor);
    select(editor, "x".repeat(20_001));
    fireEvent.click(button("Ask AI"));
    expect(screen.getByRole("status").textContent).toMatch(/at most 20,000 characters.*has 20,001/);
    fireEvent.click(button("Close"));
    select(editor, "xx");
    expect(screen.getByRole("toolbar")).toBeTruthy();
    act(() => void editor.emit("blur", { editor, event: new FocusEvent("blur"), transaction: editor.state.tr }));
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("on a phone the toolbar and the sheet sit above the keyboard, on what can be seen", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({ media: query, matches: query === "(max-width: 720px)", addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList);
    // The keyboard covers the window's last 300 pixels.
    const seen = window.innerHeight - 300;
    Object.defineProperty(window, "visualViewport", { configurable: true, value: { offsetTop: 0, height: seen, addEventListener: () => {}, removeEventListener: () => {} } });
    try {
      const editor = editorOf("Some text.");
      setup(editor);
      select(editor, "Some");
      const toolbar = screen.getByRole("toolbar", { name: "Selected text" }) as HTMLElement;
      // 8px above the keyboard, measured from the bottom so a second line grows upwards.
      expect([toolbar.style.left, toolbar.style.right, toolbar.style.top, toolbar.style.bottom]).toEqual(["8px", "8px", "", "308px"]);
      fireEvent.click(button("Ask AI"));
      const panel = screen.getByRole("region", { name: "Ask AI" });
      expect(panel.className).toBe("ai-panel ai-sheet");
      expect([panel.style.bottom, panel.style.maxHeight]).toEqual(["300px", `${Math.max(200, seen * 0.7)}px`]);
    } finally {
      delete (window as { visualViewport?: unknown }).visualViewport;
    }
  });

  it("a fallback's restart drops the words before it, so only the new answer is shown and put in", async () => {
    const editor = editorOf("Teh fox jumps.");
    setup(editor, { ask: answering([{ type: "text", text: "Declined words" }, { type: "restart" }, { type: "text", text: "The fox" }, { type: "done", stop: "end" }]).ask });
    select(editor, "Teh fox");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await screen.findByText("The fox");
    expect(screen.queryByText(/Declined/)).toBeNull();
    fireEvent.click(button("Accept"));
    expect(editor.state.doc.textContent).toBe("The fox jumps.");
  });

  it("a refusal saying AI is off or its key broke asks for the status again; other refusals don't", async () => {
    const editor = editorOf("Teh fox jumps.");
    let stale = 0;
    const askWith = async (make: (onLine: (l: InlineLine) => void) => Promise<void>, expectMessage: string) => {
      cleanup();
      setup(editor, { onStale: () => stale++, ask: (_r, _s, onLine) => make(onLine) });
      select(editor, "Teh fox");
      fireEvent.click(button("Ask AI"));
      fireEvent.click(button("Improve writing"));
      await screen.findByText(expectMessage);
    };
    await askWith(async (onLine) => onLine({ type: "error", code: "off", message: "AI is off here" }), "AI is off here");
    expect(stale).toBe(1);
    await askWith(async () => Promise.reject(new ApiError(403, "the key stopped working", "key-broken")), "the key stopped working");
    expect(stale).toBe(2);
    await askWith(async (onLine) => onLine({ type: "error", code: "busy", message: "slow down" }), "slow down");
    await askWith(async () => Promise.reject(new ApiError(429, "limit reached", "cap")), "limit reached");
    expect(stale).toBe(2);
  });

  it("Ctrl+J or ⌘J asks AI about the selection from the keyboard, with the first choice ready", () => {
    const editor = editorOf("Teh fox jumps.");
    setup(editor);
    select(editor, "Teh fox");
    const page = editor.view.dom;
    // Not with Shift or Alt, which mean something else, and not from outside the page.
    fireEvent.keyDown(page, { key: "j", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(page, { key: "j", metaKey: true, altKey: true });
    fireEvent.keyDown(document.body, { key: "j", metaKey: true });
    expect(screen.queryByRole("region", { name: "Ask AI" })).toBeNull();
    fireEvent.keyDown(page, { key: "J", metaKey: true });
    expect(screen.getByRole("region", { name: "Ask AI" })).toBeTruthy();
    expect(document.activeElement).toBe(button("Improve writing"));
    fireEvent.click(button("Close"));
    fireEvent.keyDown(page, { key: "j", ctrlKey: true });
    expect(screen.getByRole("region", { name: "Ask AI" })).toBeTruthy();
    fireEvent.click(button("Close"));
    // Nothing selected: nothing to ask about.
    act(() => void editor.commands.setTextSelection(1));
    fireEvent.keyDown(page, { key: "j", ctrlKey: true });
    expect(screen.queryByRole("region", { name: "Ask AI" })).toBeNull();
  });

  it("the toolbar stays while the keyboard is on it, and Escape there goes back to the page", () => {
    const editor = editorOf("Teh fox jumps.");
    setup(editor, { onComment: () => {} });
    select(editor, "Teh fox");
    const toolbar = screen.getByRole("toolbar");
    const ask = button("Ask AI");
    // Tab from the page to the toolbar: the page's blur names the toolbar as where focus went.
    act(() => {
      ask.focus();
      void editor.emit("blur", { editor, event: new FocusEvent("blur", { relatedTarget: ask }), transaction: editor.state.tr });
    });
    expect(screen.getByRole("toolbar")).toBe(toolbar);
    // Within the toolbar it stays.
    fireEvent.blur(ask, { relatedTarget: button("Comment") });
    expect(screen.getByRole("toolbar")).toBe(toolbar);
    const focused = vi.spyOn(editor.view, "focus").mockImplementation(() => {});
    fireEvent.keyDown(button("Comment"), { key: "Escape" });
    expect(focused).toHaveBeenCalled();
    // The page has the keyboard again: its focus brings the toolbar back with the selection.
    expect(screen.queryByRole("toolbar")).toBeNull();
    act(() => void editor.emit("focus", { editor, event: new FocusEvent("focus"), transaction: editor.state.tr }));
    expect(screen.getByRole("toolbar")).toBeTruthy();
  });

  it("the toolbar stays when the page's blur names it, before the toolbar's own focus arrives", () => {
    const editor = editorOf("Teh fox jumps.");
    setup(editor);
    select(editor, "Teh fox");
    // Only the page's blur so far: the toolbar must still be there for focus to land on.
    act(() => void editor.emit("blur", { editor, event: new FocusEvent("blur", { relatedTarget: button("Ask AI") }), transaction: editor.state.tr }));
    expect(screen.getByRole("toolbar")).toBeTruthy();
  });

  it("leaving the toolbar for somewhere else hides it", () => {
    const editor = editorOf("Teh fox jumps.");
    setup(editor);
    select(editor, "Teh fox");
    const ask = button("Ask AI");
    act(() => {
      ask.focus();
      void editor.emit("blur", { editor, event: new FocusEvent("blur", { relatedTarget: ask }), transaction: editor.state.tr });
    });
    const elsewhere = document.createElement("button");
    document.body.append(elsewhere);
    fireEvent.blur(ask, { relatedTarget: elsewhere });
    expect(screen.queryByRole("toolbar")).toBeNull();
  });

  it("nothing goes in after edit access goes, and the panel closes when the status does", async () => {
    const editor = editorOf("Teh fox jumps.");
    const view = setup(editor, { ask: answering([{ type: "text", text: "The fox" }, { type: "done", stop: "end" }]).ask });
    select(editor, "Teh fox");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await screen.findByText("The fox");
    act(() => editor.setEditable(false));
    fireEvent.click(button("Accept"));
    expect(editor.state.doc.textContent).toBe("Teh fox jumps.");
    expect(screen.queryByRole("region", { name: "Ask AI" })).toBeNull();
    act(() => editor.setEditable(true));
    select(editor, "Teh fox");
    fireEvent.click(button("Ask AI"));
    expect(screen.getByRole("region", { name: "Ask AI" })).toBeTruthy();
    view.rerender(<InlineAssist editor={editor} pageId="p_1" title="Doc" status={null} online privatePage={false} ask={answering([]).ask} allowPrivate={async () => {}} />);
    expect(screen.queryByRole("region", { name: "Ask AI" })).toBeNull();
  });

  it("an accepted answer is undone on its own, leaving typing from before it", async () => {
    const editor = editorOf("Teh fox jumps.");
    setup(editor, { ask: answering([{ type: "text", text: "The fox" }, { type: "done", stop: "end" }]).ask });
    act(() => void editor.commands.insertContentAt(editor.state.doc.content.size - 1, " Far."));
    select(editor, "Teh fox");
    fireEvent.click(button("Ask AI"));
    fireEvent.click(button("Improve writing"));
    await screen.findByText("The fox");
    const texts = () => Array.from({ length: editor.state.doc.childCount }, (_, i) => editor.state.doc.child(i).textContent);
    fireEvent.click(button("Accept"));
    expect(texts()).toEqual(["The fox jumps. Far."]);
    act(() => void editor.commands.undo());
    expect(texts()).toEqual(["Teh fox jumps. Far."]);
  });

  it("/ai with no text above says to write some first", async () => {
    const editor = editorOf("");
    setup(editor);
    act(() => {
      editor.commands.setTextSelection(1);
      editor.commands.insertContent("/ai");
    });
    act(() => void editor.view.someProp("handleKeyDown", (f) => f(editor.view, new KeyboardEvent("keydown", { key: "Enter" }))));
    expect((await screen.findByRole("status")).textContent).toBe("Write or select some text first, then ask AI about it.");
  });
});

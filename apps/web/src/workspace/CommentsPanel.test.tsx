// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { Comments, commentsState, editingExtensions, findBlock, mountEditor } from "@workspace/editor/tiptap";
import { afterEach, describe, expect, it } from "vitest";
import { sqliteRows, type FakeRows } from "../rows/testing.ts";
import { bodyText, CommentsPanel, useThreads, type CommentsPanelProps } from "./CommentsPanel.tsx";

/** The comments panel on a real editor and the device's rows (M5 PR 1). */
type Editor = ReturnType<typeof mountEditor>;
const editors: Editor[] = [];
afterEach(() => {
  cleanup();
  for (const e of editors.splice(0)) e.destroy();
  document.body.innerHTML = "";
});

const NAMES: Record<string, string> = { u_me: "Mia", u_bo: "Bo" };
const body = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

function editorOn(selected: string[] = []) {
  const element = document.createElement("div");
  document.body.append(element);
  const ydoc = jsonToYDoc({
    type: "doc",
    content: [
      { type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "The quick brown fox" }] },
      { type: "paragraph", attrs: { id: "b_2" }, content: [{ type: "text", text: "jumps over the dog" }] },
    ],
  });
  const editor = mountEditor({ element, ydoc, extensions: [...editingExtensions(), Comments.configure({ onSelect: (id) => selected.push(id) })] });
  editors.push(editor);
  return editor;
}

/** Selects `text` in the page, as a reader dragging over it would. */
function select(editor: Editor, text: string) {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text!.includes(text)) found = pos + node.text!.indexOf(text);
  });
  act(() => void editor.commands.setTextSelection({ from: found, to: found + text.length }));
}

function Harness(props: Omit<CommentsPanelProps, "threads"> & { rows: FakeRows }) {
  const threads = useThreads(props.rows, props.pageId);
  return <CommentsPanel {...props} threads={threads ?? []} />;
}

function setup(over: Partial<CommentsPanelProps> = {}, rows: FakeRows = sqliteRows()) {
  const errors: string[] = [];
  const chosen: Array<string | null> = [];
  const editor = over.editor === undefined ? editorOn() : over.editor;
  const props = {
    rows,
    pageId: "p_1",
    workspaceId: "w_1",
    me: "u_me",
    writes: rows.commentWrites,
    editor,
    mayComment: true,
    moderator: false,
    nameOf: (id: string) => NAMES[id],
    selected: null,
    onSelected: (id: string | null) => chosen.push(id),
    onError: (m: string) => errors.push(m),
    ...over,
  };
  const view = render(<Harness {...props} />);
  return { rows, editor: editor as Editor, errors, chosen, view, props };
}

const threadNamed = (quote: string) => screen.getByRole("listitem", { name: `Thread on “${quote}”` });

describe("positive", () => {
  it("starts a thread on the selection, highlights its text and lists it with its author", async () => {
    const { editor, rows } = setup();
    select(editor, "brown fox");
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const box = screen.getByLabelText("New comment on “brown fox”");
    fireEvent.change(box, { target: { value: "Which fox?" } });
    fireEvent.submit(box.closest("form")!);
    const thread = await waitFor(() => threadNamed("brown fox"));
    expect(within(thread).getByText("Which fox?")).toBeTruthy();
    expect(within(thread).getByText("You")).toBeTruthy();
    expect(rows.queue.map((q) => q.table)).toEqual(["comment_thread", "comment"]);
    await waitFor(() => expect([...editor.view.dom.querySelectorAll(".comment-anchor")].map((e) => e.textContent).join("")).toBe("brown fox"));
  });

  it("replies, resolves to hide a thread, shows it again on asking, and reopens it", async () => {
    const { rows } = setup();
    const id = await rows.commentWrites.start("p_1", "w_1", { blockId: "b_2", start: null, end: null, quote: "jumps over the dog" }, body("First"), "u_me");
    const thread = await waitFor(() => threadNamed("jumps over the dog"));
    fireEvent.click(within(thread).getByRole("button", { name: "Reply" }));
    const reply = within(thread).getByLabelText("Reply");
    fireEvent.change(reply, { target: { value: "Second" } });
    fireEvent.submit(reply.closest("form")!);
    await waitFor(() => expect(within(threadNamed("jumps over the dog")).getByText("Second")).toBeTruthy());
    fireEvent.click(within(threadNamed("jumps over the dog")).getByRole("button", { name: "Resolve" }));
    await waitFor(() => expect(screen.queryByRole("listitem", { name: "Thread on “jumps over the dog”" })).toBeNull());
    fireEvent.click(screen.getByLabelText("Show resolved (1)"));
    const resolved = threadNamed("jumps over the dog");
    expect(within(resolved).getByText("Resolved")).toBeTruthy();
    expect(within(resolved).queryByRole("button", { name: "Reply" })).toBeNull();
    fireEvent.click(within(resolved).getByRole("button", { name: "Reopen" }));
    await waitFor(async () => expect((await rows.threads("p_1")).find((t) => t.id === id)!.resolvedAt).toBeNull());
  });

  it("lets the author edit and delete their comment, and names others by name", async () => {
    const { rows } = setup();
    const thread = await rows.commentWrites.start("p_1", "w_1", { blockId: "b_1", start: null, end: null, quote: "The quick brown fox" }, body("Mine"), "u_me");
    rows.put("comment", { id: "c_bo", thread_id: thread, page_id: "p_1", workspace_id: "w_1", author_id: "u_bo", body: JSON.stringify(body("Bo's")), edited_at: "2026-12-11T10:00:00Z", created_at: "2099-01-01T00:00:00Z" });
    const item = await waitFor(() => threadNamed("The quick brown fox"));
    const [mine, bos] = within(item).getAllByRole("listitem");
    expect(within(bos!).getByText("Bo")).toBeTruthy();
    expect(within(bos!).getByText("(edited)")).toBeTruthy();
    expect(within(bos!).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(within(bos!).queryByRole("button", { name: "Delete" })).toBeNull();
    fireEvent.click(within(mine!).getByRole("button", { name: "Edit" }));
    const box = within(mine!).getByLabelText("Edit comment") as HTMLTextAreaElement;
    expect(box.value).toBe("Mine");
    fireEvent.change(box, { target: { value: "Mine, better" } });
    fireEvent.submit(box.closest("form")!);
    await waitFor(() => expect(within(threadNamed("The quick brown fox")).getByText("Mine, better")).toBeTruthy());
    fireEvent.click(within(within(threadNamed("The quick brown fox")).getAllByRole("listitem")[0]!).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(within(threadNamed("The quick brown fox")).getAllByRole("listitem")).toHaveLength(1));
  });

  it("lets a moderator delete anyone's comment, and marks the thread chosen in the page", async () => {
    const rows = sqliteRows();
    const thread = await rows.commentWrites.start("p_1", "w_1", { blockId: "b_1", start: null, end: null, quote: "The quick brown fox" }, body("x"), "u_me");
    await rows.db.prepare("UPDATE comment SET author_id = 'u_bo'").run();
    setup({ moderator: true, selected: thread }, rows);
    const item = await waitFor(() => threadNamed("The quick brown fox"));
    expect(item.className).toContain("active");
    expect(within(item).getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(within(item).queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("chooses a thread from the panel, and the page tells of a highlight clicked", async () => {
    const picked: string[] = [];
    const editor = editorOn(picked);
    const { rows, chosen } = setup({ editor });
    const id = await rows.commentWrites.start("p_1", "w_1", { blockId: "b_2", start: null, end: null, quote: "jumps over the dog" }, body("x"), "u_me");
    fireEvent.click(within(await waitFor(() => threadNamed("jumps over the dog"))).getByRole("button", { name: /jumps over the dog/ }));
    expect(chosen).toEqual([id]);
    await waitFor(() => expect(commentsState(editor.state).placed.get(id)).toBeTruthy());
    const block = findBlock(editor.state.doc, "b_2")!;
    editor.view.someProp("handleClick", (f) => f(editor.view, block.pos + 2, new MouseEvent("click")));
    expect(picked).toEqual([id]);
  });
});

describe("mentions in comments", () => {
  const PEOPLE = [
    { id: "u_bo", name: "Bo" },
    { id: "u_bob", name: "Bob" },
    { id: "u_cy", name: "Cy" },
  ];
  const type = (box: HTMLElement, value: string, at = value.length) => fireEvent.change(box, { target: { value, selectionStart: at, selectionEnd: at } });
  async function replying() {
    const rows = sqliteRows();
    await rows.commentWrites.start("p_1", "w_1", { blockId: "b_1", start: null, end: null, quote: "quick" }, body("First"), "u_me");
    const told: string[][] = [];
    setup({ people: PEOPLE, onMentioned: (ids) => told.push(ids) }, rows);
    fireEvent.click(await screen.findByRole("button", { name: "Reply" }));
    const box = screen.getByLabelText("Reply") as HTMLTextAreaElement;
    return { rows, told, box, sent: async () => (await rows.threads("p_1"))[0]!.comments.map((c) => c.body as { content: Array<{ content: unknown[] }> }) };
  }

  it("lists people for @, picks with the keyboard, and sends a mention", async () => {
    const { box, told, sent } = await replying();
    type(box, "Hi @b");
    expect(screen.getAllByRole("option").map((o) => [o.textContent, o.getAttribute("aria-selected")])).toEqual([["Bo", "true"], ["Bob", "false"]]);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "ArrowDown" });
    fireEvent.keyDown(box, { key: "ArrowUp" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("Hi @Bob ");
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await waitFor(() => expect(told).toEqual([["u_bob"]]));
    expect((await sent()).at(-1)!.content[0]!.content).toEqual([{ type: "text", text: "Hi " }, { type: "mention", attrs: { kind: "user", targetId: "u_bob" } }, { type: "text", text: " " }]);
  });

  it("sends a typed name as text, tells nobody, and closes the list on Escape without giving up the comment", async () => {
    const { box, told, sent } = await replying();
    type(box, "@Bo");
    fireEvent.keyDown(box, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    type(box, "@Bob");
    expect(screen.queryByRole("listbox")).toBeNull();
    type(box, "@Bob and @c");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Cy"]);
    fireEvent.blur(box);
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.submit(box.closest("form")!);
    await waitFor(async () => expect(await sent()).toHaveLength(2));
    expect(told).toEqual([]);
  });

  it("keeps a comment's mentions when it is edited, and tells of only the people added", async () => {
    const { box, told, sent } = await replying();
    type(box, "@bo");
    fireEvent.click(screen.getByRole("option", { name: "Bo" }));
    fireEvent.submit(box.closest("form")!);
    await screen.findByText("@Bo", { exact: false });
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" }).at(-1)!);
    const edit = screen.getByLabelText("Edit comment") as HTMLTextAreaElement;
    expect(edit.value).toBe("@Bo ");
    type(edit, "@Bo and @c");
    fireEvent.keyDown(edit, { key: "Tab" });
    fireEvent.submit(edit.closest("form")!);
    await waitFor(() => expect(told).toEqual([["u_bo"], ["u_cy"]]));
    expect(JSON.stringify((await sent()).at(-1))).toContain("u_bo");
  });
});

describe("negative", () => {
  it("shows no Comment, Reply or Resolve to someone who may only view", async () => {
    const rows = sqliteRows();
    await rows.commentWrites.start("p_1", "w_1", { blockId: "b_1", start: null, end: null, quote: "q" }, body("x"), "u_me");
    setup({ mayComment: false }, rows);
    const item = await waitFor(() => threadNamed("q"));
    expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Reply" })).toBeNull();
    expect(within(item).queryByRole("button", { name: "Resolve" })).toBeNull();
  });

  it("asks for a selection where there's no block to comment on, or no editor yet", () => {
    setup({ editor: null });
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(screen.getByRole("status").textContent).toBe("Select text in the page to comment on it.");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("doesn't send an empty comment, and reports a write that fails", async () => {
    const { editor, errors } = setup();
    select(editor, "quick");
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const box = screen.getByLabelText("New comment on “quick”");
    fireEvent.change(box, { target: { value: "   " } });
    expect((screen.getAllByRole("button", { name: "Comment" }).at(-1) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(box.closest("form")!);
    expect(errors).toEqual([]);
    const rows = sqliteRows();
    cleanup();
    const failing = setup({ writes: { ...rows.commentWrites, start: () => Promise.reject(new Error("disk full")) } }, rows);
    select(failing.editor, "quick");
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const again = screen.getByLabelText("New comment on “quick”");
    fireEvent.change(again, { target: { value: "hi" } });
    fireEvent.submit(again.closest("form")!);
    await waitFor(() => expect(failing.errors).toEqual(["disk full"]));
    expect(screen.getByLabelText("New comment on “quick”")).toBeTruthy();
  });

  it("shows a body that isn't a comment as one that can't be shown, without Edit", async () => {
    const rows = sqliteRows();
    const thread = await rows.commentWrites.start("p_1", "w_1", { blockId: "b_1", start: null, end: null, quote: "q" }, body("x"), "u_me");
    await rows.db.prepare("UPDATE comment SET body = ? WHERE thread_id = ?").run(JSON.stringify({ type: "doc", content: [{ type: "heading", content: [] }] }), thread);
    setup({}, rows);
    const item = await waitFor(() => threadNamed("q"));
    expect(within(item).getByText("This comment can't be shown.")).toBeTruthy();
    expect(within(item).queryByRole("button", { name: "Edit" })).toBeNull();
    expect(bodyText(null, () => undefined)).toBeNull();
  });
});

describe("edge cases", () => {
  it("starts a thread for each press of the page's own Comment, and none for a press made before it mounted", () => {
    const { editor, view, props } = setup({ startAsked: 3 });
    select(editor, "brown fox");
    expect(screen.queryByLabelText("New comment on “brown fox”")).toBeNull();
    view.rerender(<Harness {...props} startAsked={4} />);
    expect(screen.getByLabelText("New comment on “brown fox”")).toBeTruthy();
    // Mounted again, as after History, with the same count: nothing new was pressed.
    view.unmount();
    render(<Harness {...props} startAsked={4} />);
    expect(screen.queryByLabelText("New comment on “brown fox”")).toBeNull();
  });

  it("says a thread's text was removed when it is deleted from the page", async () => {
    const { editor, rows } = setup();
    select(editor, "over");
    // A range thread needs the page bound to Yjs; the panel makes one from the selection.
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    fireEvent.change(screen.getByLabelText("New comment on “over”"), { target: { value: "hm" } });
    fireEvent.submit(screen.getByLabelText("New comment on “over”").closest("form")!);
    await waitFor(() => threadNamed("over"));
    const block = findBlock(editor.state.doc, "b_2")!;
    act(() => void editor.commands.deleteRange({ from: block.pos, to: block.pos + block.node.nodeSize }));
    await waitFor(() => expect(within(threadNamed("over")).getByText("On text that was removed")).toBeTruthy());
    expect((await rows.threads("p_1"))[0]!.quote).toBe("over");
  });

  it("says there are no comments, and cancels a new one with Escape", () => {
    const { editor } = setup();
    expect(screen.getByText("No comments yet. Select some text, then choose Comment.")).toBeTruthy();
    select(editor, "fox");
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    fireEvent.keyDown(screen.getByLabelText("New comment on “fox”"), { key: "Escape" });
    expect(screen.queryByLabelText("New comment on “fox”")).toBeNull();
  });

  it("sends with Cmd or Ctrl+Enter, and names an unknown author Someone", async () => {
    const { editor, rows } = setup();
    select(editor, "dog");
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    fireEvent.change(screen.getByLabelText("New comment on “dog”"), { target: { value: "line one\nline two" } });
    fireEvent.keyDown(screen.getByLabelText("New comment on “dog”"), { key: "Enter", ctrlKey: true });
    const item = await waitFor(() => threadNamed("dog"));
    expect(within(item).getByText("line one\nline two", { normalizer: (s) => s })).toBeTruthy();
    expect((await rows.threads("p_1"))[0]!.comments[0]!.body).toMatchObject({ content: [{ type: "paragraph" }, { type: "paragraph" }] });
    rows.db.prepare("UPDATE comment SET author_id = 'u_gone'").run();
    rows.put("comment_thread", { ...(rows.db.prepare("SELECT * FROM comment_thread").get() as { id: string }) });
    await waitFor(() => expect(within(threadNamed("dog")).getByText("Someone")).toBeTruthy());
    // An author whose account was deleted has none (M7 PR 4).
    rows.db.prepare("UPDATE comment SET author_id = NULL").run();
    rows.put("comment_thread", { ...(rows.db.prepare("SELECT * FROM comment_thread").get() as { id: string }) });
    await waitFor(() => expect(within(threadNamed("dog")).getByText("A deleted account")).toBeTruthy());
  });

  it("cuts a long quote short in the panel, and names a thread on an empty block a block", async () => {
    const rows = sqliteRows();
    await rows.commentWrites.start("p_1", "w_1", { blockId: "b_1", start: null, end: null, quote: "x".repeat(120) }, body("long"), "u_me");
    await rows.commentWrites.start("p_1", "w_1", { blockId: "b_2", start: null, end: null, quote: "" }, body("empty"), "u_me");
    setup({}, rows);
    await waitFor(() => expect(screen.getByRole("listitem", { name: `Thread on “${"x".repeat(80)}…”` })).toBeTruthy());
    expect(within(screen.getByRole("listitem", { name: "Thread on “”" })).getByText("A block")).toBeTruthy();
  });

  it("writes a mention as @ and a name, someone for a person it doesn't know, and a line break as one", () => {
    const doc = (target: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Ask " }, { type: "mention", attrs: { kind: "user", targetId: target } }, { type: "hardBreak" }, { type: "text", text: "today" }] }] });
    expect(bodyText(doc("u_bo"), (id) => NAMES[id])).toBe("Ask @Bo\ntoday");
    expect(bodyText(doc("u_x"), (id) => NAMES[id])).toBe("Ask @someone\ntoday");
  });

  it("draws nothing on an editor that has gone", async () => {
    const editor = editorOn();
    editor.destroy();
    const rows = sqliteRows();
    await rows.commentWrites.start("p_1", "w_1", { blockId: "b_1", start: null, end: null, quote: "q" }, body("x"), "u_me");
    setup({ editor, selected: "t_x" }, rows);
    await waitFor(() => threadNamed("q"));
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    expect(screen.getByRole("status").textContent).toBe("Select text in the page to comment on it.");
  });
});

// @vitest-environment happy-dom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { memoryLocal } from "../offline/testing.ts";
import { PageEditor } from "./PageEditor.tsx";
import { fakeConnector, type FakeConnection } from "./testing.ts";

/**
 * The editor marks its local copy while it holds edits the server hasn't saved, so a sign-in by someone else on the
 * device spares it (M2 PR 13d), and clears the mark once the server has saved them or the copy is deleted.
 */

afterEach(cleanup);
const NAME = "fw1:u_1:s:p_1";
const T0 = 1_000_000;
const body = (text: string) => Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text }] }] }));
/** An edit on this device: the real connection holds it unsent before the editor hears of the change. */
const edit = (c: FakeConnection, text = "typed") =>
  act(() => {
    c.saved = false;
    c.doc.getMap("edits").set("k", text);
  });
/** A change that arrives from the server, which leaves the page as saved as it was. */
const fromServer = (c: FakeConnection, text: string) => act(() => c.doc.getMap("edits").set("k", text));
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

async function opened(withCopy = true) {
  const local = memoryLocal();
  local.stored.set(NAME, body("kept"));
  const marks: Array<[string, boolean]> = [];
  const mark = (name: string, unsent: boolean) => {
    marks.push([name, unsent]);
    local.markUnsent(name, unsent, T0);
  };
  const { connect, made } = fakeConnector();
  const open = withCopy ? local.open : async () => null;
  const noAccess = vi.fn();
  const view = render(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open, mark, unsent: (name) => local.unsentCopies().has(name) }} onNoAccess={noAccess} />);
  await waitFor(() => expect(made).toHaveLength(1));
  await frame();
  const marked = () => local.unsentCopies().get(NAME);
  return { local, marks, made, c: made[0]!, view, marked, connect, noAccess };
}

describe("positive", () => {
  it("marks the copy on an edit the server hasn't saved, and clears the mark once it has", async () => {
    const { c, marked } = await opened();
    expect(marked()).toBeUndefined();
    edit(c);
    expect(marked()).toBe(T0);
    act(() => c.set("open", false));
    expect(marked()).toBe(T0);
    act(() => c.set("open", true));
    expect(marked()).toBeUndefined();
  });

  it("marks an edit made while not connected, which stays marked until a later save", async () => {
    const { c, marked } = await opened();
    act(() => c.set("connecting"));
    edit(c, "offline");
    edit(c, "more");
    expect(marked()).toBe(T0);
    act(() => c.set("closed"));
    expect(marked()).toBe(T0);
  });
});

describe("negative", () => {
  it("doesn't mark a change from the server while everything is saved", async () => {
    const { c, marks } = await opened();
    act(() => c.set("open", true));
    fromServer(c, "from the server");
    expect(marks.filter(([, unsent]) => unsent)).toEqual([]);
  });

  it("marks nothing without a stored copy, as nothing outlives the page", async () => {
    const { c, marks } = await opened(false);
    edit(c);
    act(() => c.set("open", true));
    expect(marks).toEqual([]);
  });

  it("clears the mark when access is gone and the copy is deleted", async () => {
    const { c, marked } = await opened();
    edit(c);
    expect(marked()).toBe(T0);
    act(() => c.set("revoked"));
    expect(marked()).toBeUndefined();
  });

  it("says whether words went with it when access goes: those not saved, and not those that were (decision 0164)", async () => {
    const first = await opened();
    act(() => first.c.set("connecting"));
    edit(first.c, "offline");
    act(() => first.c.set("revoked"));
    expect(first.noAccess.mock.calls[0]).toEqual([true]);
    expect(first.marked()).toBeUndefined();
    cleanup();
    const second = await opened();
    edit(second.c);
    act(() => second.c.set("open", true));
    act(() => second.c.set("revoked"));
    expect(second.noAccess.mock.calls[0]).toEqual([false]);
  });

  it("clears the mark when the server refuses the copy, which is then deleted", async () => {
    const { c, marked } = await opened();
    edit(c);
    act(() => c.set("rejected"));
    expect(marked()).toBeUndefined();
  });

  it("doesn't mark the refused copy again for an edit that lands before the page reloads", async () => {
    const { c, marked, made } = await opened();
    edit(c);
    act(() => {
      c.set("rejected");
      c.saved = false;
      c.doc.getMap("edits").set("k", "late");
    });
    expect(marked()).toBeUndefined();
    await waitFor(() => expect(made).toHaveLength(2));
    expect(marked()).toBeUndefined();
  });
});

describe("edge cases", () => {
  it("stops marking once the page closes, and leaves the mark for the copy it kept", async () => {
    const { c, marked, view, marks } = await opened();
    edit(c);
    view.unmount();
    const before = marks.length;
    edit(c, "after close");
    expect(marks.length).toBe(before);
    expect(marked()).toBe(T0);
  });

  it("marks again after a save when a new edit is waiting", async () => {
    const { c, marks } = await opened();
    edit(c, "one");
    act(() => c.set("open", true));
    edit(c, "two");
    expect(marks.map(([, unsent]) => unsent)).toEqual([true, false, true]);
  });

  it("uses the newest mark function without remounting the page", async () => {
    const { c, made, view, local, connect } = await opened();
    const second: string[] = [];
    view.rerender(<PageEditor pageId="p_1" connect={connect} local={{ name: NAME, open: local.open, mark: (n) => void second.push(n) }} />);
    edit(c);
    expect(second).toEqual([NAME]);
    expect(made).toHaveLength(1);
  });
});

// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { jsonToYDoc } from "@workspace/editor";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { MAX_REOPENS, PageEditor, STATE_LABEL } from "./PageEditor.tsx";
import { fakeConnector, typeInto } from "./testing.ts";

afterEach(cleanup);

const status = () => screen.getByRole("status");
const editorDom = () => document.querySelector(".editor .ProseMirror");

describe("positive", () => {
  it("connects, mounts the editor once synced, and shows saving then saved", () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    expect(made).toHaveLength(1);
    expect(made[0]!.pageId).toBe("p_1");
    expect(status().textContent).toBe(STATE_LABEL.connecting);
    expect(editorDom()).toBeNull();
    act(() => made[0]!.set("open", false));
    expect(editorDom()).not.toBeNull();
    expect(status().textContent).toBe("Saving…");
    act(() => made[0]!.set("open", true));
    expect(status().textContent).toBe("Saved");
    expect(status().getAttribute("data-state")).toBe("saved");
  });

  it("shows the synced body and edits it in place", () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    const doc = made[0]!.doc;
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_1" }, content: [{ type: "text", text: "from the server" }] }] })));
    act(() => made[0]!.set("open", true));
    expect(editorDom()!.textContent).toBe("from the server");
  });

  it("reopens with a fresh connection when the token expires, keeping the same document", () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    act(() => made[0]!.set("open", true));
    act(() => made[0]!.set("expired"));
    expect(made).toHaveLength(2);
    expect(made[1]!.doc).toBe(made[0]!.doc);
    expect(status().textContent).toBe(STATE_LABEL.connecting);
    act(() => made[1]!.set("open", true));
    expect(status().textContent).toBe("Saved");
  });
});

describe("negative", () => {
  it("hides the editor and says so when access is denied or revoked", () => {
    for (const end of ["denied", "revoked"] as const) {
      const { connect, made } = fakeConnector();
      const view = render(<PageEditor pageId="p_1" connect={connect} />);
      act(() => made[0]!.set("open", true));
      act(() => made[0]!.set(end));
      expect(status().textContent).toBe(STATE_LABEL["no-access"]);
      expect(editorDom()).toBeNull();
      expect((document.querySelector(".editor") as HTMLElement).hidden).toBe(true);
      view.unmount();
    }
  });

  it("never loads a body that fails validation, and stops syncing it", () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    // Two blocks with one id: the gate would never allow it, but the editor must not trust that.
    const bad = jsonToYDoc({ type: "doc", content: [{ type: "paragraph", attrs: { id: "b_x" } }] });
    const body = bad.getXmlFragment("body");
    body.insert(1, [(body.get(0) as Y.XmlElement).clone()]);
    Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(bad));
    act(() => made[0]!.set("open", true));
    expect(status().textContent).toBe(STATE_LABEL.invalid);
    expect(editorDom()).toBeNull();
    expect(made[0]!.closed).toBe(true);
  });

  it("recovers from a refused edit once, keeping the text; a second refusal soon after makes the editor read-only", async () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_refused" connect={connect} />);
    typeInto(made[0]!.doc, "typed here");
    act(() => made[0]!.set("open", true));
    act(() => made[0]!.set("rejected"));
    await waitFor(() => expect(made).toHaveLength(2));
    expect(made[1]!.doc).not.toBe(made[0]!.doc);
    expect(screen.getByRole("alert").textContent).toContain("couldn't be saved");
    act(() => made[1]!.set("open", true));
    expect(editorDom()!.getAttribute("contenteditable")).toBe("true");
    act(() => made[1]!.set("too-large"));
    expect(status().textContent).toBe(STATE_LABEL.rejected);
    expect(editorDom()!.getAttribute("contenteditable")).toBe("false");
    expect(made).toHaveLength(2);
  });
});

describe("edge cases", () => {
  // Partial mounting is on in the app (docs/design/partial-mounting.md): blocks past the first 200 start dormant.
  const longPage = (blocks: number) => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_long" connect={connect} />);
    const content = Array.from({ length: blocks }, (_, i) => ({ type: "paragraph", attrs: { id: `b_${i}` }, content: [{ type: "text", text: `block ${i}` }] }));
    Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content })));
    act(() => made[0]!.set("open", true));
    return editorDom()!.querySelectorAll(":scope > .dormant");
  };

  it("renders a long page partially: blocks past the first 200 are dormant text until woken", () => {
    const dormant = longPage(201);
    expect(dormant).toHaveLength(1);
    expect(dormant[0]!.textContent).toBe("block 200");
  });

  it("renders a page of exactly 200 blocks in full", () => {
    expect(longPage(200)).toHaveLength(0);
  });

  it(`stops reopening after ${MAX_REOPENS} expiries in a row and asks to sign in again`, () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    for (let i = 0; i <= MAX_REOPENS; i++) act(() => made.at(-1)!.set("expired"));
    expect(made).toHaveLength(MAX_REOPENS + 1);
    expect(status().textContent).toBe(STATE_LABEL["signed-out"]);
  });

  it("closes the connection and ignores late events after unmounting, and reconnects for a new page", () => {
    const { connect, made } = fakeConnector();
    const view = render(<PageEditor pageId="p_1" connect={connect} />);
    view.rerender(<PageEditor pageId="p_2" connect={connect} />);
    expect(made.map((c) => [c.pageId, c.closed])).toEqual([
      ["p_1", true],
      ["p_2", false],
    ]);
    view.unmount();
    expect(made[1]!.closed).toBe(true);
    expect(() => made[0]!.set("open", true)).not.toThrow();
  });

  it("counts expiries again from zero after a successful open", () => {
    const { connect, made } = fakeConnector();
    render(<PageEditor pageId="p_1" connect={connect} />);
    for (let round = 0; round < MAX_REOPENS + 2; round++) {
      act(() => made.at(-1)!.set("open", true));
      act(() => made.at(-1)!.set("expired"));
    }
    expect(made).toHaveLength(MAX_REOPENS + 3);
    expect(status().textContent).toBe(STATE_LABEL.connecting);
  });
});

/** A page showing one file and one image, whose source answers `state` for both. */
async function pageWithFiles(state: (id: string) => Promise<{ malware: boolean; missing?: boolean }>) {
  const { connect, made } = fakeConnector();
  const page = (answer: typeof state) => <PageEditor pageId="p_files" connect={connect} attachments={{ url: (id) => `/api/attachments/${id}`, state: answer }} />;
  const view = render(page(state));
  const content = [
    { type: "file", attrs: { id: "b_f", attachmentId: "a_file0000000000000001", name: "plan.pdf", size: 3 } },
    { type: "image", attrs: { id: "b_i", attachmentId: "a_imag0000000000000001", url: null, alt: "chart" } },
  ];
  Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(jsonToYDoc({ type: "doc", content })));
  act(() => made[0]!.set("open", true));
  await waitFor(() => expect(document.querySelector('.editor [data-type="file"] .file-name')).not.toBeNull());
  act(() => void document.querySelector('.editor [data-type="image"] img')?.dispatchEvent(new Event("error")));
  return { made, rerender: (answer: typeof state) => view.rerender(page(answer)) };
}
const fileBlock = () => document.querySelector<HTMLElement>('.editor [data-type="file"]')!;

describe("positive, files that can't be opened (decision 0151)", () => {
  it("says so on the page itself, for a file that is gone and for one found to hold malware", async () => {
    await pageWithFiles(async () => ({ malware: false, missing: true }));
    await waitFor(() => expect(fileBlock().textContent).toContain("This file isn't available."));
    expect(fileBlock().querySelector("a")!.hasAttribute("href")).toBe(false);
    cleanup();
    await pageWithFiles(async () => ({ malware: true }));
    await waitFor(() => expect(fileBlock().textContent).toContain("Found to hold malware"));
    await waitFor(() => expect(document.querySelector('.editor [data-type="image"]')!.textContent).toContain("found to hold malware"));
  });
});

describe("negative, files that can't be opened (decision 0151)", () => {
  it("says nothing of a file that is there, or when nobody can say", async () => {
    for (const answer of [async () => ({ malware: false, missing: false }), () => Promise.reject(new Error("offline"))]) {
      await pageWithFiles(answer);
      await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
      expect(fileBlock().querySelector("a")!.getAttribute("href")).toBe("/api/attachments/a_file0000000000000001");
      expect(fileBlock().textContent).not.toMatch(/available|malware/);
      cleanup();
    }
  });
});

describe("edge cases, files that can't be opened (decision 0151)", () => {
  it("asks the source it has now, without remounting the page when only the source's object changed", async () => {
    const asked: string[] = [];
    const { made, rerender } = await pageWithFiles(async (id) => (asked.push(`old ${id}`), { malware: false }));
    const before = editorDom();
    rerender(async (id) => (asked.push(`new ${id}`), { malware: false, missing: true }));
    expect(editorDom()).toBe(before);
    expect(made).toHaveLength(1);
    asked.length = 0;
    const more = { type: "doc", content: [{ type: "file", attrs: { id: "b_g", attachmentId: "a_file0000000000000002", name: "late.pdf", size: 3 } }] };
    act(() => Y.applyUpdate(made[0]!.doc, Y.encodeStateAsUpdate(jsonToYDoc(more))));
    await waitFor(() => expect(asked).toContain("new a_file0000000000000002"));
    expect(asked.filter((a) => a.startsWith("old"))).toEqual([]);
  });
});

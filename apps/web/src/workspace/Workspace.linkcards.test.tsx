// @vitest-environment happy-dom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/** Who may ask for link cards' titles (M1b PR 3): people who can edit the page, through the server, for that page. */

afterEach(cleanup);

const GUEST: Account = { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "guest" }] };
const PAGES = [page({ id: "p_a", title: "Alpha", sortKey: "a1" }), page({ id: "p_b", title: "Beta", sortKey: "a2" })];

async function setup(path: string, account: Account, edit: ReadonlySet<string> = new Set(), readOnly = false) {
  const { api, rows } = fakeWorld(PAGES, account, { edit });
  const connector = fakeConnector();
  render(<Workspace api={api} connect={connector.connect} rows={rows} path={path} navigate={() => {}} />);
  await screen.findByLabelText("Page title");
  await waitFor(() => expect(connector.made).toHaveLength(1));
  // The page service says when a page is read-only, as it does for a guest who can only view it.
  connector.made[0]!.readOnly = readOnly;
  act(() => connector.made[0]!.set("open", true));
  await waitFor(() => expect(document.querySelector(".editor .ProseMirror")).not.toBeNull());
  const editor = (document.querySelector(".editor .ProseMirror") as unknown as { editor: { extensionManager: { extensions: Array<{ name: string; options: { title: unknown } }> } } }).editor;
  const title = editor.extensionManager.extensions.find((e) => e.name === "linkPreviews")!.options.title as ((url: string) => Promise<string | null>) | null;
  return { api, rows, title, connector, dom: document.querySelector(".editor .ProseMirror")! };
}

describe("positive", () => {
  it("lets a member ask, through the server, for the open page", async () => {
    const { api, title, dom } = await setup("/p/p_a", ACCOUNT);
    expect(dom.getAttribute("data-link-titles")).toBe("on");
    api.previewing = async () => "From the server";
    expect(await title!("https://example.com/")).toBe("From the server");
    expect(api.calls).toContain("link preview p_a https://example.com/");
  });

  it("lets a guest ask on a page they can edit", async () => {
    const { title } = await setup("/p/p_a", GUEST, new Set(["p_a"]));
    expect(title).not.toBeNull();
  });
});

describe("negative", () => {
  it("never lets a guest ask on a page they can only read: the editor is read-only, so nothing asks", async () => {
    const { api, dom } = await setup("/p/p_b", GUEST, new Set(["p_a"]), true);
    await waitFor(() => expect(dom.getAttribute("contenteditable")).toBe("false"));
    // The card's button is hidden on a read-only page, and a click that gets through asks nothing.
    dom.dispatchEvent(new CustomEvent("link-card-ask", { bubbles: true, detail: { done: () => {} } }));
    await act(async () => {});
    expect(api.calls.filter((c) => c.startsWith("link preview"))).toEqual([]);
  });

  it("keeps the same editor when a guest's access changes, rather than mounting it again", async () => {
    const { connector, rows } = await setup("/p/p_b", GUEST, new Set(["p_a"]));
    const r = rows.latest();
    const row = { id: "u_1:p_b", page_id: "p_b", user_id: "u_1", workspace_id: "w_1", parent_id: null, title: "Beta", icon: null, sort_key: "a2", trashed_at: null };
    const title = () => screen.getByLabelText("Page title") as HTMLInputElement;
    act(() => r.put("guest_page", { ...row, level: "edit" }));
    await waitFor(() => expect(title().readOnly).toBe(false));
    act(() => r.put("guest_page", { ...row, level: "view" }));
    await waitFor(() => expect(title().readOnly).toBe(true));
    expect(connector.made).toHaveLength(1);
  });
});

describe("edge cases", () => {
  it("passes the server's refusal on as a failure the editor treats as no title", async () => {
    const { api, title } = await setup("/p/p_a", ACCOUNT);
    api.previewing = async () => Promise.reject(new Error("at most 30 link titles an hour"));
    await expect(title!("https://example.com/")).rejects.toThrow("30 link titles");
  });
});

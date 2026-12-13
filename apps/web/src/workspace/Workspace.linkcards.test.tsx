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

async function setup(path: string, account: Account, edit: ReadonlySet<string> = new Set()) {
  const { api, rows } = fakeWorld(PAGES, account, { edit });
  const connector = fakeConnector();
  render(<Workspace api={api} connect={connector.connect} rows={rows} path={path} navigate={() => {}} />);
  await screen.findByLabelText("Page title");
  await waitFor(() => expect(connector.made).toHaveLength(1));
  act(() => connector.made[0]!.set("open", true));
  await waitFor(() => expect(document.querySelector(".editor .ProseMirror")).not.toBeNull());
  const editor = (document.querySelector(".editor .ProseMirror") as unknown as { editor: { extensionManager: { extensions: Array<{ name: string; options: { title: unknown } }> } } }).editor;
  const title = editor.extensionManager.extensions.find((e) => e.name === "linkPreviews")!.options.title as ((url: string) => Promise<string | null>) | null;
  return { api, title, dom: document.querySelector(".editor .ProseMirror")! };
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
  it("never lets a guest ask on a page they can only read", async () => {
    const { title, dom } = await setup("/p/p_b", GUEST, new Set(["p_a"]));
    expect(title).toBeNull();
    expect(dom.hasAttribute("data-link-titles")).toBe(false);
  });
});

describe("edge cases", () => {
  it("passes the server's refusal on as a failure the editor treats as no title", async () => {
    const { api, title } = await setup("/p/p_a", ACCOUNT);
    api.previewing = async () => Promise.reject(new Error("at most 30 link titles an hour"));
    await expect(title!("https://example.com/")).rejects.toThrow("30 link titles");
  });
});

// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeRows } from "../rows/testing.ts";
import type { Unsaved } from "../rows/writes.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * The share dialog in the workspace (M2 PR 11b): who gets the Share button, shares written on the device and queued,
 * shares from pages above and from other devices, refusals in the "couldn't save" list, and when the dialog closes.
 */
afterEach(cleanup);

const as = (role: Account["workspaces"][number]["role"], more: Account["workspaces"] = []): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }, ...more] });
const PAGES = [page({ id: "p_top", title: "Top" }), page({ id: "p_a", title: "Alpha", parentId: "p_top" }), page({ id: "p_b", title: "Beta" })];
function setup(account: Account = as("member"), path = "/p/p_a") {
  const { api, rows } = fakeWorld(PAGES, account);
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />;
  const rendered = render(view(path));
  return { api, rows, visited, go: (at: string) => rendered.rerender(view(at)) };
}
/** Gus and Ann, guests, as the server's sync would put them on the device, once it has opened the rows. */
async function guests(service: { made: unknown[]; latest: () => FakeRows }) {
  await waitFor(() => expect(service.made).toHaveLength(1));
  const rows = service.latest();
  act(() =>
    rows.batch(() => {
      for (const [id, name] of [
        ["u_g", "Gus"],
        ["u_n", "Ann"],
      ] as const) {
        rows.put("workspace_member", { id: `${id}:w_1`, workspace_id: "w_1", user_id: id, role: "guest" });
        rows.put("profile", { id, name });
      }
    }),
  );
}
const shareButton = () => screen.queryByRole("button", { name: "Share" });
const dialog = () => screen.queryByRole("dialog", { name: /^Share / });
const sharedWith = () =>
  within(dialog()!)
    .queryAllByRole("listitem")
    .map((li) => li.textContent);
async function openDialog() {
  fireEvent.click(await screen.findByRole("button", { name: "Share" }));
  return within((await screen.findByRole("dialog", { name: "Share “Alpha”" })) as HTMLElement);
}

describe("positive", () => {
  it("lets a member share a page with a guest, change their access and stop, each written on the device for the queue", async () => {
    const { rows } = setup();
    await guests(rows);
    const d = await openDialog();
    await waitFor(() => expect((d.getByLabelText("Guest") as HTMLSelectElement).options).toHaveLength(2));
    fireEvent.change(d.getByLabelText("Guest"), { target: { value: "u_g" } });
    fireEvent.change(d.getByLabelText("Access"), { target: { value: "edit" } });
    fireEvent.click(d.getByRole("button", { name: "Share" }));
    await waitFor(() => expect((d.getByLabelText("Access for Gus") as HTMLSelectElement).value).toBe("edit"));
    fireEvent.change(d.getByLabelText("Access for Gus"), { target: { value: "view" } });
    await waitFor(() => expect((d.getByLabelText("Access for Gus") as HTMLSelectElement).value).toBe("view"));
    fireEvent.click(d.getByRole("button", { name: "Stop sharing with Gus" }));
    await waitFor(() => expect(d.queryByLabelText("Access for Gus")).toBeNull());
    expect(d.getByText("Not shared with any guests.")).toBeTruthy();
    expect(rows.latest().queue).toEqual([
      { op: "PUT", id: "u_g:p_a" },
      { op: "PATCH", id: "u_g:p_a" },
      { op: "DELETE", id: "u_g:p_a" },
    ]);
  });

  it("shows shares from the page above, and ones another device made, as they arrive", async () => {
    const { rows } = setup(as("owner"));
    await guests(rows);
    const d = await openDialog();
    act(() => rows.latest().put("page_share", { id: "u_n:p_top", page_id: "p_top", user_id: "u_n", level: "edit" }));
    await waitFor(() => expect(d.getByRole("list", { name: "Shared through pages above" }).textContent).toBe("Ann can edit, through “Top”"));
    act(() => rows.latest().put("page_share", { id: "u_g:p_a", page_id: "p_a", user_id: "u_g", level: "view" }));
    await waitFor(() => expect((d.getByLabelText("Access for Gus") as HTMLSelectElement).value).toBe("view"));
    expect(rows.latest().queue).toEqual([]);
  });

  it("closes with Done, and opens again from the button", async () => {
    const { rows } = setup(as("admin"));
    await guests(rows);
    const d = await openDialog();
    fireEvent.click(d.getByRole("button", { name: "Done" }));
    expect(dialog()).toBeNull();
    await openDialog();
  });
});

describe("negative", () => {
  it("gives a guest no Share button", async () => {
    const { rows } = setup(as("guest"));
    await waitFor(() => expect(rows.made).toHaveLength(1));
    expect(await screen.findByLabelText("Page title")).toBeTruthy();
    expect(shareButton()).toBeNull();
  });

  it("gives a Private page no Share button: it can't be shared", async () => {
    const { rows, go } = setup();
    await guests(rows);
    act(() => rows.latest().put("page", { id: "p_mine", workspace_id: "w_1", parent_id: null, scope: "private", title: "Mine", icon: null, sort_key: "a9", trashed_at: null, created_by: "u_1" }));
    go("/p/p_mine");
    expect(await screen.findByText("Private: only you can see this page.")).toBeTruthy();
    expect(shareButton()).toBeNull();
  });

  it("lists a share the server refused by the page and the person, with what a refused share means", async () => {
    const { rows } = setup();
    await guests(rows);
    await screen.findByLabelText("Page title");
    const refused: Unsaved = { id: "o_1", table: "page_share", rowId: "u_g:p_a", op: "PUT", data: { page_id: "p_a", user_id: "u_g", level: "edit" }, status: "rejected:invalid", reason: "share with members of this workspace", at: "2026-12-08T00:00:00Z" };
    await act(() => rows.latest().refuse([refused]));
    const item = within(await screen.findByRole("region", { name: "Couldn't save" })).getByRole("listitem").textContent;
    expect(item).toContain("Sharing “Alpha” with Gus (can edit)");
    expect(item).toContain("The page is Private, or they aren't in the workspace any more.");
  });

  it("shows an error when a share can't be written, and when the shares can't be read", async () => {
    const { rows } = setup();
    await guests(rows);
    const d = await openDialog();
    await waitFor(() => expect(d.getByLabelText("Guest")).toBeTruthy());
    rows.latest().failNextWrite();
    fireEvent.click(d.getByRole("button", { name: "Share" }));
    expect((await screen.findByRole("alert")).textContent).toBe("the database is closed");
    expect(rows.latest().queue).toEqual([]);
    fireEvent.click(d.getByRole("button", { name: "Done" }));
    rows.latest().shares = async () => Promise.reject(new Error("disk"));
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Can't read who this page is shared with. Reload the page to try again."));
  });
});

describe("edge cases", () => {
  it("closes the dialog when another page opens, and doesn't bring it back on returning", async () => {
    const { rows, go } = setup();
    await guests(rows);
    await openDialog();
    go("/p/p_b");
    await screen.findByDisplayValue("Beta");
    expect(dialog()).toBeNull();
    go("/p/p_a");
    await screen.findByDisplayValue("Alpha");
    expect(dialog()).toBeNull();
    expect(shareButton()).not.toBeNull();
  });

  it("closes the dialog on a switch to another workspace, and doesn't bring it back on switching back", async () => {
    const { rows } = setup(as("member", [{ id: "w_2", name: "Lab", role: "owner" }]));
    await guests(rows);
    await openDialog();
    fireEvent.change(screen.getByRole("combobox", { name: "Workspace" }), { target: { value: "w_2" } });
    await waitFor(() => expect(dialog()).toBeNull());
    fireEvent.change(screen.getByRole("combobox", { name: "Workspace" }), { target: { value: "w_1" } });
    await screen.findByDisplayValue("Alpha");
    expect(dialog()).toBeNull();
  });

  it("shows no page's shares in another page's dialog: not while reading, and not when the first page's read ends late", async () => {
    const { rows, go } = setup();
    await guests(rows);
    act(() => rows.latest().put("page_share", { id: "u_g:p_a", page_id: "p_a", user_id: "u_g", level: "edit" }));
    let d = await openDialog();
    await waitFor(() => expect(d.queryByLabelText("Access for Gus")).not.toBeNull());
    fireEvent.click(d.getByRole("button", { name: "Done" }));
    // Alpha's next read is held back until Beta's dialog has read its own.
    const read = rows.latest().shares;
    let release = () => {};
    rows.latest().shares = async (id) => {
      const found = await read(id);
      if (id === "p_a") await new Promise<void>((r) => (release = r));
      return found;
    };
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    go("/p/p_b");
    await screen.findByDisplayValue("Beta");
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    d = within(screen.getByRole("dialog", { name: "Share “Beta”" }));
    expect(d.queryByLabelText("Access for Gus")).toBeNull();
    await waitFor(() => expect(d.getByText("Not shared with any guests.")).toBeTruthy());
    await act(async () => release());
    expect(d.queryByLabelText("Access for Gus")).toBeNull();
  });

  it("clears the last dialog's shares the moment another page's dialog opens", async () => {
    const { rows, go } = setup();
    await guests(rows);
    act(() => rows.latest().put("page_share", { id: "u_g:p_a", page_id: "p_a", user_id: "u_g", level: "edit" }));
    const d = await openDialog();
    await waitFor(() => expect(d.queryByLabelText("Access for Gus")).not.toBeNull());
    go("/p/p_b");
    await screen.findByDisplayValue("Beta");
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(within(screen.getByRole("dialog", { name: "Share “Beta”" })).queryByLabelText("Access for Gus")).toBeNull();
  });

  it("tells a member with no guests to ask an owner or admin, and an owner to invite one", async () => {
    const { rows } = setup();
    await waitFor(() => expect(rows.made).toHaveLength(1));
    const d = await openDialog();
    expect(d.getByText("There are no guests in this workspace yet. An owner or admin can invite one.")).toBeTruthy();
    cleanup();
    const owner = setup(as("owner"));
    await waitFor(() => expect(owner.rows.made).toHaveLength(1));
    expect((await openDialog()).getByText("There are no guests in this workspace yet. Invite one from Members.")).toBeTruthy();
  });

  it("takes the dialog and button away from a member made a guest while it's open", async () => {
    const { rows } = setup();
    await guests(rows);
    const d = await openDialog();
    await waitFor(() => expect(d.getByLabelText("Guest")).toBeTruthy());
    fireEvent.click(d.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(sharedWith()[0]).toContain("Ann"));
    await act(async () => rows.latest().put("workspace_member", { id: "m_w_1_u_1", workspace_id: "w_1", user_id: "u_1", role: "guest" }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(shareButton()).toBeNull();
  });
});

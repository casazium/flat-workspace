// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeRows } from "../rows/testing.ts";
import type { Unsaved } from "../rows/writes.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * A guest's workspace (M2 PR 11d): the pages shared with them, from their own rows; edits, new pages inside, moves and
 * the trash on the pages shared with them to edit, written to those rows for the queue; nothing of the rest; and the
 * view following their level and role as the rows change.
 */
afterEach(cleanup);

const GUEST: Account = { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "guest" }] };
const PAGES = [
  page({ id: "p_a", title: "Alpha", sortKey: "a1" }),
  page({ id: "p_kid", title: "Kid", parentId: "p_a", sortKey: "a1" }),
  page({ id: "p_b", title: "Beta", sortKey: "a2" }),
  page({ id: "p_c", title: "Gamma", sortKey: "a3" }),
];
const EDIT = new Set(["p_a", "p_kid", "p_c"]);
function setup({ path = "/p/p_a", pages = PAGES, edit = EDIT, account = GUEST }: { path?: string; pages?: typeof PAGES; edit?: ReadonlySet<string>; account?: Account } = {}) {
  const { api, rows } = fakeWorld(pages, account, { edit });
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />;
  const rendered = render(view(path));
  return { api, rows, visited, go: (at: string) => rendered.rerender(view(at)) };
}
const opened = async (service: { made: unknown[]; latest: () => FakeRows }) => {
  await waitFor(() => expect(service.made).toHaveLength(1));
  await screen.findByLabelText("Page title");
  return service.latest();
};
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
/** The sidebar's pages as "parent > page". */
const outline = () =>
  within(sidebar())
    .queryAllByRole("link")
    .filter((a) => a.getAttribute("href")?.startsWith("/p/") === true)
    .map((a) => {
      const parent = a.closest("ul")?.closest("li")?.querySelector("a");
      return parent === null || parent === undefined ? a.textContent : `${parent.textContent} > ${a.textContent}`;
    });
const addButtons = () => within(sidebar()).queryAllByRole("button", { name: /^New page inside / }).map((b) => b.getAttribute("aria-label"));
const title = () => screen.getByLabelText("Page title") as HTMLInputElement;
const guestRow = (rows: FakeRows, pageId: string) => rows.db.prepare("SELECT parent_id AS parentId, title, trashed_at AS trashedAt, level FROM guest_page WHERE page_id = ?").get(pageId);
const refusal = (over: Partial<Unsaved>): Unsaved => ({ id: "o_1", table: "guest_page", rowId: "u_1:p_a", op: "PATCH", data: { title: "x" }, status: "rejected:forbidden", reason: null, at: "2026-12-08T00:00:00.000Z", ...over });

describe("positive", () => {
  it("shows a guest the pages shared with them under “Shared with you”, with a + only inside pages they can edit", async () => {
    const { rows } = setup();
    await opened(rows);
    await waitFor(() => expect(outline()).toEqual(["Alpha", "Alpha > Kid", "Beta", "Gamma"]));
    expect(within(sidebar()).getByRole("region", { name: "Shared with you" })).toBeTruthy();
    expect(addButtons()).toEqual(["New page inside Alpha", "New page inside Kid", "New page inside Gamma"]);
    expect(screen.queryByRole("button", { name: "+ New page" })).toBeNull();
    expect(within(sidebar()).queryByRole("region", { name: "Private" })).toBeNull();
    expect(within(sidebar()).queryByRole("link", { name: "Members" })).toBeNull();
  });

  it("makes a new page inside an editable page as the guest's own row, queued under the id the server will give it, and opens it", async () => {
    const { rows, visited } = setup();
    const r = await opened(rows);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "New page inside Gamma" }));
    await waitFor(() => expect(visited).toHaveLength(1));
    const id = visited[0]!.slice("/p/".length);
    expect(r.queue).toEqual([{ op: "PUT", id: `u_1:${id}` }]);
    expect(guestRow(r, id)).toEqual({ parentId: "p_c", title: "", trashedAt: null, level: "edit" });
    await waitFor(() => expect(outline()).toContain("Gamma > Untitled"));
    expect(await r.creating()).toEqual(new Set([id]));
  });

  it("renames, trashes and restores a page shared with them to edit, through their own row", async () => {
    const { rows, visited } = setup();
    const r = await opened(rows);
    expect(title().readOnly).toBe(false);
    fireEvent.change(title(), { target: { value: "Alpha’s plan" } });
    fireEvent.blur(title());
    await waitFor(() => expect(outline()).toContain("Alpha’s plan"));
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(outline()).toEqual(["Beta", "Gamma"]));
    expect(visited).toEqual(["/"]);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Trash" }));
    // The list opens empty and fills on the next read of the rows, so wait for the button itself.
    const trash = await screen.findByRole("list", { name: "Trash" });
    fireEvent.click(await within(trash).findByRole("button", { name: "Restore" }));
    await waitFor(() => expect(outline()).toEqual(["Alpha’s plan", "Alpha’s plan > Kid", "Beta", "Gamma"]));
    expect(r.queue).toEqual([
      { op: "PATCH", id: "u_1:p_a" },
      { op: "PATCH", id: "u_1:p_a" },
      { op: "PATCH", id: "u_1:p_a" },
    ]);
  });

  it("moves a page into another page they can edit, offering no top level, no Private and no view-only page", async () => {
    const { rows } = setup({ path: "/p/p_kid" });
    const r = await opened(rows);
    fireEvent.click(screen.getByRole("button", { name: "Move" }));
    const d = within(await screen.findByRole("dialog", { name: "Move “Kid”" }));
    const options = [...(d.getByLabelText("Move to") as HTMLSelectElement).options].map((o) => `${o.textContent}${o.disabled ? " [x]" : ""}`);
    expect(options).toEqual(["Alpha (here now) [x]", "Beta (view only) [x]", "Gamma"]);
    fireEvent.click(d.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(outline()).toEqual(["Alpha", "Beta", "Gamma", "Gamma > Kid"]));
    expect(r.queue).toEqual([{ op: "PATCH", id: "u_1:p_kid" }]);
    expect(screen.queryByRole("dialog", { name: /^Move / })).toBeNull();
  });
});

describe("negative", () => {
  it("keeps a page shared with them to view read-only: no rename, Move, trash or Share", async () => {
    const { rows } = setup({ path: "/p/p_b" });
    const r = await opened(rows);
    expect(title().readOnly).toBe(true);
    fireEvent.change(title(), { target: { value: "Mine now" } });
    fireEvent.blur(title());
    expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Move to trash" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(r.queue).toEqual([]);
    expect(guestRow(r, "p_b")).toMatchObject({ title: "Beta" });
  });

  it("offers no + inside a view-only page, at the top or under a page they can edit", async () => {
    const { rows } = setup({ edit: new Set(["p_a", "p_c"]) });
    await opened(rows);
    await waitFor(() => expect(outline()).toEqual(["Alpha", "Alpha > Kid", "Beta", "Gamma"]));
    expect(addButtons()).toEqual(["New page inside Alpha", "New page inside Gamma"]);
  });

  it("never offers a guest sharing, even on a page they can edit", async () => {
    const { rows } = setup();
    await opened(rows);
    expect(screen.getByRole("button", { name: "Move" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
  });

  it("lists a view-only page in the trash without Restore, and a guest's refused change by the page's name and the server's words", async () => {
    const pages = [...PAGES.slice(0, 3), page({ id: "p_old", title: "Old", sortKey: "a4", trashedAt: "2026-12-01T00:00:00.000Z" })];
    const { rows } = setup({ pages });
    const r = await opened(rows);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Trash" }));
    // The list opens empty and fills on the next read of the rows, so wait for the page itself.
    const trash = await screen.findByRole("list", { name: "Trash" });
    expect(await within(trash).findByText("Old")).toBeTruthy();
    expect(within(trash).getByText("View only")).toBeTruthy();
    expect(within(trash).queryByRole("button", { name: "Restore" })).toBeNull();
    await act(() => r.refuse([refusal({ data: { parent_id: null }, status: "rejected:forbidden", reason: "guests can't make top-level pages" })]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByText("Moving “Alpha”")).toBeTruthy();
    expect(within(list).getByText("Guests can't make top-level pages.")).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("tells a guest nothing is shared with them yet, in the sidebar and the page area", async () => {
    const { rows } = setup({ path: "/", pages: [] });
    await waitFor(() => expect(rows.made).toHaveLength(1));
    expect(await screen.findByText("Nothing in this workspace is shared with you yet.")).toBeTruthy();
    expect(screen.getByText("Nothing in this workspace is shared with you yet. Pages appear here once someone shares one.")).toBeTruthy();
    expect(addButtons()).toEqual([]);
  });

  it("asks a guest with pages to pick one shared with them, not to create one", async () => {
    const { rows } = setup({ path: "/" });
    await waitFor(() => expect(rows.made).toHaveLength(1));
    expect(await screen.findByText("Pick a page shared with you.")).toBeTruthy();
  });

  it("follows the guest's level as their row changes: view to edit opens the title and Move, and back closes them", async () => {
    const { rows } = setup({ path: "/p/p_b" });
    const r = await opened(rows);
    const row = { id: "u_1:p_b", page_id: "p_b", user_id: "u_1", workspace_id: "w_1", parent_id: null, title: "Beta", icon: null, sort_key: "a2", trashed_at: null };
    act(() => r.put("guest_page", { ...row, level: "edit" }));
    await waitFor(() => expect(title().readOnly).toBe(false));
    expect(screen.getByRole("button", { name: "Move" })).toBeTruthy();
    expect(addButtons()).toContain("New page inside Beta");
    act(() => r.put("guest_page", { ...row, level: "view" }));
    await waitFor(() => expect(title().readOnly).toBe(true));
    expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
  });

  it("gives a guest made a member the workspace's controls once their membership row says so", async () => {
    const { rows } = setup();
    const r = await opened(rows);
    act(() => r.put("workspace_member", { id: "m_w_1_u_1", workspace_id: "w_1", user_id: "u_1", role: "member" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "+ New page" })).toBeTruthy());
    expect(within(sidebar()).getByRole("region", { name: "Private" })).toBeTruthy();
    expect(within(sidebar()).queryByRole("region", { name: "Shared with you" })).toBeNull();
    expect(addButtons()).toEqual(["New page inside Alpha", "New page inside Kid", "New page inside Beta", "New page inside Gamma"]);
  });
});

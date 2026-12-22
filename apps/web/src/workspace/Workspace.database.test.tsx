// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PROPS, seedDatabase } from "../database/testing.tsx";
import type { Unsaved } from "../rows/writes.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * Databases in the workspace (M3 PR 3): made from the sidebar, opened to their table, rows opened as pages with their
 * properties above the body, and refused database changes in "Couldn't save" with the server's reason.
 */
afterEach(cleanup);

function setup(path = "/", { account = ACCOUNT, seed = {} as Parameters<typeof seedDatabase>[1] } = {}) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  const { connect, made } = fakeConnector();
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />;
  const rendered = render(view(path));
  const seeded = waitFor(() => {
    const latest = rows.latest();
    seedDatabase(latest, seed);
    return latest;
  });
  return { rows, visited, made, seeded, go: (at: string) => rendered.rerender(view(at)) };
}
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
/** The sidebar's pages: its links to pages, not the footer's to screens such as Import. */
const links = () =>
  within(sidebar())
    .queryAllByRole("link")
    .filter((a) => a.getAttribute("href")?.startsWith("/p/") === true)
    .map((a) => a.textContent);

describe("positive", () => {
  it("offers a row trashed from its table back by name, and Undo returns it there", async () => {
    const { visited, seeded } = setup("/p/d_1");
    const rows = await seeded;
    fireEvent.click(await screen.findByRole("button", { name: "Move Row 1 to the trash" }));
    expect((await screen.findByText(/^Moved “/)).textContent).toBe("Moved “Row 1” to the trash.");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Move Row 1 to the trash" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(await screen.findByRole("button", { name: "Move Row 1 to the trash" })).toBeTruthy();
    expect(screen.queryByText(/^Moved “/)).toBeNull();
    expect(visited).toEqual([]);
    expect(rows.queue.map((q) => q.op)).toEqual(["PATCH", "PATCH"]);
  });

  it("goes to the database when an open row is trashed, and back to the row on Undo", async () => {
    const { visited, seeded } = setup("/p/r_00001");
    await seeded;
    await screen.findByLabelText("Properties");
    fireEvent.click(screen.getByRole("button", { name: "Move to trash" }));
    await waitFor(() => expect(visited).toEqual(["/p/d_1"]));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(visited).toEqual(["/p/d_1", "/p/r_00001"]));
  });

  it("opens a database shared with a guest to edit as a database: they add a row, and edit a row's properties", async () => {
    const { rows, go } = await asGuest("edit");
    expect(await screen.findByRole("grid", { name: "Rows" })).toBeTruthy();
    await screen.findByText("Row 2");
    fireEvent.click(await screen.findByRole("button", { name: "+ New row" }));
    await waitFor(() => expect(rows.queue.map((q) => [q.op, q.table ?? "page"])).toEqual([
      ["PUT", "page"],
      ["PUT", "row_values"],
    ]));
    // The row goes in the guest's page table, as a member's does: database rows aren't guest rows.
    expect(rows.db.prepare("SELECT kind, parent_id AS parentId, scope FROM page WHERE id = ?").get(rows.queue[0]!.id)).toEqual({ kind: "row", parentId: "d_1", scope: "workspace" });
    go("/p/r_00001");
    const properties = await screen.findByLabelText("Properties");
    expect(within(properties).getByRole("button", { name: "Cost: change" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Tasks" })).toBeTruthy();
    // The open row's database grants edit to the row alone: the page shared to view stays read-only.
    expect(screen.getByRole("button", { name: "New page inside Tasks" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "New page inside Alpha" })).toBeNull();
  });

  it("makes a database from the sidebar: its page and table view, then opens it", async () => {
    const { rows, visited, go } = setup();
    await waitFor(() => expect(links()).toContain("Alpha"));
    fireEvent.click(screen.getByRole("button", { name: "+ New database" }));
    await waitFor(() => expect(visited).toHaveLength(1));
    const latest = rows.latest();
    expect(latest.queue.map((q) => [q.op, q.table ?? "page"])).toEqual([
      ["PUT", "page"],
      ["PUT", "database_view"],
    ]);
    const id = latest.queue[0]!.id;
    expect(visited).toEqual([`/p/${id}`]);
    expect(latest.db.prepare("SELECT kind, scope FROM page WHERE id = ?").get(id)).toEqual({ kind: "database", scope: "workspace" });
    go(visited[0]!);
    expect(await screen.findByRole("grid", { name: "Rows" })).toBeTruthy();
    expect(screen.getByText("No rows yet. Add one to start.")).toBeTruthy();
    // A database has no text of its own: nothing connects to apps/sync for it.
    expect(screen.queryByText(/Saving the new page/)).toBeNull();
  });

  it("lists a database in the sidebar but not its rows, and opens a row from the table", async () => {
    const { seeded, visited } = setup("/p/d_1");
    await seeded;
    await waitFor(() => expect(links()).toEqual(["Tasks", "Alpha"]));
    await screen.findByText("Row 3");
    fireEvent.click(screen.getByRole("button", { name: "Open Row 2" }));
    expect(visited).toEqual(["/p/r_00002"]);
  });

  it("opens a row as a page, with its database to go back to, its properties, and its text", async () => {
    const { seeded, visited, made } = setup("/p/r_00002", { seed: { cells: (i) => ({ [PROPS.select.id]: i === 1 ? "o_done" : "o_todo" }) } });
    await seeded;
    expect(((await screen.findByLabelText("Page title")) as HTMLInputElement).value).toBe("Row 2");
    const back = screen.getByRole("link", { name: "Back to Tasks" });
    fireEvent.click(back);
    expect(visited).toEqual(["/p/d_1"]);
    const properties = await screen.findByRole("button", { name: "Status: change" });
    expect(properties.textContent).toBe("Done");
    // A row stays in its database: it isn't moved or shared on its own.
    expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(screen.getByRole("button", { name: "Move to trash" })).toBeTruthy();
    await waitFor(() => expect(made.map((c) => c.pageId)).toContain("r_00002"));
  });

  it("makes a Private database, and says it is Private", async () => {
    const { rows, visited, go } = setup();
    await waitFor(() => expect(links()).toContain("Alpha"));
    fireEvent.click(screen.getByRole("button", { name: "New private database" }));
    await waitFor(() => expect(visited).toHaveLength(1));
    const id = rows.latest().queue[0]!.id;
    expect(rows.latest().db.prepare("SELECT scope FROM page WHERE id = ?").get(id)).toEqual({ scope: "private" });
    go(visited[0]!);
    expect((await screen.findByRole("note")).textContent).toBe("Private: only you can see this database.");
  });
});

describe("negative", () => {
  it("shows a guest who may only view a database its table and a row's properties, read-only, and no database to make", async () => {
    const { rows, go } = await asGuest("view");
    expect(await screen.findByRole("grid", { name: "Rows" })).toBeTruthy();
    await screen.findByText("Row 1");
    // The page list, edit rights included, has been read once the guest's own row shows in the sidebar.
    await waitFor(() => expect(links()).toContain("Tasks"));
    expect(screen.queryByRole("button", { name: "+ New row" })).toBeNull();
    expect(screen.queryByRole("button", { name: "+ New database" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New private database" })).toBeNull();
    go("/p/r_00001");
    await screen.findByRole("link", { name: "Back to Tasks" });
    expect(screen.queryByRole("button", { name: "Cost: change" })).toBeNull();
    expect(rows.queue).toEqual([]);
  });

  it("lists a cell the server refused with the row's name and the server's reason", async () => {
    const { rows, seeded } = setup("/p/d_1");
    await seeded;
    await screen.findByText("Row 1");
    const refused: Unsaved = {
      id: "o_9",
      table: "row_values",
      rowId: "r_00001",
      op: "PATCH",
      data: { cells: "{}" },
      status: "rejected:invalid",
      reason: "Status: one of its options expected",
      at: "2026-12-10T10:00:00.000Z",
    };
    await act(() => rows.latest().refuse([refused]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByRole("listitem").textContent).toContain("Editing “Row 1”");
    expect(within(list).getByText("Status: one of its options expected.")).toBeTruthy();
  });

  it("says a row the device doesn't hold, or one in a trashed database, isn't in the workspace", async () => {
    const { seeded, go } = setup("/p/r_none");
    const rows = await seeded;
    expect(await screen.findByText("This page isn't in the workspace. It may be in the trash.")).toBeTruthy();
    rows.db.prepare("UPDATE page SET trashed_at = '2026-12-10T00:00:00Z' WHERE id = 'd_1'").run();
    go("/p/r_00001");
    expect(await screen.findByText("This page isn't in the workspace. It may be in the trash.")).toBeTruthy();
  });

  it("says when it can't read the database or the row from the device", async () => {
    const { seeded, go } = setup("/p/d_1");
    const rows = await seeded;
    await screen.findByText("Row 1");
    rows.database = () => Promise.reject(new Error("disk"));
    act(() => rows.put("profile", { id: "u_9", name: "Someone" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Can't read this database. Reload the page to try again.");
    rows.rowPage = () => Promise.reject(new Error("disk"));
    go("/p/r_00001");
    expect(await screen.findByText("Can't read this row. Reload the page to try again.")).toBeTruthy();
  });
});

/** The workspace as a guest who holds database d_1 through their own row, shared at `level`, and its rows as pages. */
async function asGuest(level: "view" | "edit") {
  const guest: Account = { ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role: "guest" }] };
  const { seeded, go } = setup("/p/d_1", { account: guest });
  const rows = await seeded;
  act(() => {
    // A guest holds the database page in their own row, never in page: it goes first, as the row's notice rereads all.
    rows.db.prepare("DELETE FROM page WHERE id = 'd_1'").run();
    rows.put("guest_page", { id: "u_1:d_1", user_id: "u_1", page_id: "d_1", workspace_id: "w_1", level, kind: "database", title: "Tasks", icon: null, parent_id: null, sort_key: "a0000", trashed_at: null });
  });
  rows.queue.length = 0;
  return { rows, go };
}

describe("edge cases", () => {
  it("reads the table again when the server's rows arrive, and keeps the row page on its database's changes", async () => {
    const { seeded } = setup("/p/d_1", { seed: { count: 1 } });
    const rows = await seeded;
    await screen.findByText("Row 1");
    act(() => rows.put("page", { id: "r_new", workspace_id: "w_1", parent_id: "d_1", scope: "workspace", kind: "row", title: "From elsewhere", icon: null, sort_key: "a00009", trashed_at: null, created_by: "u_2" }));
    expect(await screen.findByText("From elsewhere")).toBeTruthy();
    // A row's cells written elsewhere show without a reload.
    act(() => rows.put("row_values", { id: "r_new", database_id: "d_1", workspace_id: "w_1", cells: JSON.stringify({ [PROPS.text.id]: "hello" }), unconverted: "{}" }));
    expect(await screen.findByText("hello")).toBeTruthy();
  });

  it("names an untitled database in a row's way back, and the database itself in the sidebar", async () => {
    const { seeded } = setup("/p/r_00001");
    const rows = await seeded;
    act(() => {
      rows.db.prepare("UPDATE page SET title = '' WHERE id = 'd_1'").run();
      rows.put("profile", { id: "u_1", name: "Ada" });
    });
    expect(await screen.findByRole("link", { name: "Back to Untitled" })).toBeTruthy();
  });
});

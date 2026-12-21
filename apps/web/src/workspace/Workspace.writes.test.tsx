// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Account, type Page } from "./api.ts";
import { memoryLocal } from "../offline/testing.ts";
import type { Unsaved } from "../rows/writes.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * The workspace's writes on the device (M2 PR 10b): the "couldn't save" list, signing out with changes still waiting
 * to upload, and a session that ends without the person signing out, which keeps their rows (and so their queue).
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const ALPHA_BETA = () => [page({ id: "p_a", title: "Alpha" }), page({ id: "p_b", title: "Beta" })];
type Options = { path?: string; account?: Account | null; local?: ReturnType<typeof memoryLocal> };
function setup(pages: Page[] = ALPHA_BETA(), { path = "/", account = ACCOUNT, local }: Options = {}) {
  const { api, rows } = fakeWorld(pages, account);
  const { connect } = fakeConnector();
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={connect} rows={rows} path={at} navigate={(p) => visited.push(p)} {...(local === undefined ? {} : { local })} />;
  const rendered = render(view(path));
  return { api, rows, visited, rendered, rerender: () => rendered.rerender(view(path)) };
}
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
/** The sidebar's pages: its links to pages, not the footer's to screens such as Import. */
const links = () =>
  within(sidebar())
    .queryAllByRole("link")
    .filter((a) => a.getAttribute("href")?.startsWith("/p/") === true)
    .map((a) => a.textContent);
const unsavedList = () => screen.queryByRole("region", { name: "Couldn't save" });
const refusal = (over: Partial<Unsaved> = {}): Unsaved => ({
  id: "o_1",
  table: "page",
  rowId: "p_a",
  op: "PATCH",
  data: { title: "Alpha plan" },
  status: "rejected:forbidden",
  reason: "you can't edit this page",
  at: "2026-12-08T10:00:00.000Z",
  ...over,
});

describe("positive", () => {
  it("lists a change the server refused, says why, and takes it off the list when dismissed", async () => {
    const { rows } = setup();
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    expect(unsavedList()).toBeNull();
    await act(() => rows.latest().refuse([refusal()]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByRole("listitem").textContent).toContain("Renaming “Alpha” to “Alpha plan”");
    expect(within(list).getByText("You can't make this change.")).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "Dismiss: Renaming “Alpha” to “Alpha plan”" }));
    await waitFor(() => expect(unsavedList()).toBeNull());
    expect(rows.latest().db.prepare("SELECT count(*) AS n FROM unsaved").get()).toEqual({ n: 0 });
  });

  it("shows what a refused comment said, with a way to copy it", async () => {
    const copied: string[] = [];
    vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => void copied.push(text));
    const { rows } = setup();
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    const body = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "A long considered reply" }] }] });
    await act(() => rows.latest().refuse([refusal({ table: "comment", rowId: "c_1", op: "PUT", data: { thread_id: "t_1", body } }), refusal({ id: "o_2" })]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByText("A long considered reply")).toBeTruthy();
    // Only the comment has text to copy.
    fireEvent.click(within(list).getByRole("button", { name: "Copy the text" }));
    expect(await within(list).findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(copied).toEqual(["A long considered reply"]);
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("not allowed"));
    fireEvent.click(within(list).getByRole("button", { name: "Copied" }));
    expect(await within(list).findByRole("button", { name: "Couldn't copy: select the text instead" })).toBeTruthy();
  });

  it("asks before signing out with changes waiting to upload, and stays signed in when told to", async () => {
    const { api, rows } = setup(undefined, { path: "/p/p_a" });
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    fireEvent.change(title, { target: { value: "Alpha plan" } });
    fireEvent.blur(title);
    await waitFor(() => expect(rows.latest().queue).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const ask = await screen.findByRole("alertdialog", { name: "Sign out with unsaved changes" });
    expect(ask.textContent).toContain("1 change on this device hasn't reached the server yet. Signing out deletes it.");
    fireEvent.click(within(ask).getByRole("button", { name: "Stay signed in" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.calls).toEqual([]);
    expect(rows.latest().state.cleared).toBe(false);
    expect(screen.getByLabelText("Page title")).toBeTruthy();
  });

  it("signs out anyway when told to, deleting the waiting changes with the device's rows", async () => {
    const local = memoryLocal();
    const { api, rows } = setup(undefined, { local });
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    await waitFor(() => expect(rows.latest().queue).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "+ New page" }));
    await waitFor(() => expect(rows.latest().queue).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    const ask = await screen.findByRole("alertdialog");
    expect(ask.textContent).toContain("2 changes on this device haven't reached the server yet. Signing out deletes them.");
    fireEvent.click(within(ask).getByRole("button", { name: "Sign out anyway" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(api.calls).toEqual(["signOut"]);
    expect(rows.latest().state.cleared).toBe(true);
    // Chosen, so nothing is kept for later: the next load deletes every rows database.
    expect(local.unsentRows().size).toBe(0);
    expect(rows.swept.at(-1)).toBeNull();
    expect(rows.spared.at(-1)).toEqual([]);
  });

  it("keeps the rows of someone whose session ended, so their changes upload when they sign in again", async () => {
    const local = memoryLocal();
    const { api, rows } = setup(undefined, { local });
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    fireEvent.click(screen.getByRole("button", { name: "+ New page" }));
    await waitFor(() => expect(rows.latest().queue).toHaveLength(1));
    // PowerSync's connector hears 401 and apps/server confirms the session is gone.
    await act(async () => rows.made[0]!.signOut());
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect([...local.unsentRows().keys()]).toEqual(["u_1"]);
    expect(rows.swept.at(-1)).toBe("u_1");
    expect(rows.made[0]!.rows.state.cleared).toBe(false);
    expect(local.recall()).toBeNull();
    expect(api.calls).toEqual([]);
  });

  it("deletes the rows of someone whose session ended with nothing waiting to upload (M7 PR 6d)", async () => {
    const local = memoryLocal();
    const { rows } = setup(undefined, { local });
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    await act(async () => rows.made[0]!.signOut());
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(local.unsentRows().size).toBe(0);
    expect(rows.swept.at(-1)).toBeNull();
    expect(local.recall()).toBeNull();
  });
});

describe("negative", () => {
  it("names a refused change's page as \"a page\" once the device no longer has it, and explains a status it doesn't know", async () => {
    const { rows } = setup();
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    await act(() => rows.latest().refuse([refusal({ id: "o_2", rowId: "p_gone", data: { trashed_at: "2026-12-08T00:00:00Z" }, status: "rejected:mystery", reason: null })]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByRole("listitem").textContent).toContain("Moving a page to the trash");
    expect(within(list).getByText("The server refused it (rejected:mystery).")).toBeTruthy();
  });

  it("doesn't ask, and signs out at once, when nothing is waiting to upload", async () => {
    const { api } = setup();
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(api.calls).toEqual(["signOut"]);
  });

  it("shows a failed sign-out and keeps the device's rows when the server can't be reached", async () => {
    const { api, rows } = setup();
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    api.signOut = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toBe("can't reach the server");
    expect(rows.latest().state.cleared).toBe(false);
    expect(links()).toEqual(["Alpha", "Beta"]);
  });

  it("gives a guest nothing to write with, so nothing is queued", async () => {
    const guest: Account = { ...ACCOUNT, user: { id: "u_g", email: "gil@example.test", name: "Gil" }, workspaces: [{ id: "w_1", name: "Studio", role: "guest" }] };
    const { rows } = setup(undefined, { account: guest, path: "/p/p_a" });
    const title = (await screen.findByLabelText("Page title")) as HTMLInputElement;
    expect(title.readOnly).toBe(true);
    fireEvent.change(title, { target: { value: "Changed" } });
    fireEvent.blur(title);
    expect(screen.queryByRole("button", { name: "+ New page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Move to trash" })).toBeNull();
    expect(rows.latest().queue).toEqual([]);
  });
});

describe("edge cases", () => {
  it("after a session ends, a reload while signed out still keeps that person's rows, and their next sign-in stops keeping them once nothing waits", async () => {
    const local = memoryLocal();
    local.markRowsUnsent("u_1", true);
    const first = setup(undefined, { account: null, local });
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(first.rows.spared).toEqual([["u_1"]]);
    expect([...local.unsentRows().keys()]).toEqual(["u_1"]);
    cleanup();
    // Signing in as them opens the same rows, whose queue then drains; the keep is no longer needed.
    const again = setup(undefined, { local });
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    expect(again.rows.swept).toEqual(["u_1"]);
    await waitFor(() => expect(local.unsentRows().size).toBe(0));
  });

  it("keeps the rows of someone whose changes wait when another person signs in, works, and signs out (decision 0121)", async () => {
    const local = memoryLocal();
    local.markRowsUnsent("u_other", true);
    const { rows } = setup(undefined, { local });
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    expect([rows.swept, rows.spared]).toEqual([["u_1"], [["u_other"]]]);
    // This person's own changes come and go without touching the other's note.
    fireEvent.click(screen.getByRole("button", { name: "+ New page" }));
    await waitFor(() => expect([...local.unsentRows().keys()].sort()).toEqual(["u_1", "u_other"]));
    await act(async () => rows.latest().deliver());
    await waitFor(() => expect([...local.unsentRows().keys()]).toEqual(["u_other"]));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect([rows.swept.at(-1), rows.spared.at(-1)]).toEqual([null, ["u_other"]]);
  });

  it("deletes another person's rows once their changes have waited over 30 days, or when none wait", async () => {
    const local = memoryLocal();
    local.markRowsUnsent("u_old", true, Date.now() - 32 * 86_400_000);
    const { rows } = setup(undefined, { local });
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    expect([rows.swept, rows.spared]).toEqual([["u_1"], [[]]]);
    expect(local.unsentRows().size).toBe(0);
  });

  it("keeps nothing of someone found in no workspace, and still spares another person's changes", async () => {
    const local = memoryLocal();
    local.markRowsUnsent("u_1", true);
    local.markRowsUnsent("u_other", true);
    const { rows } = setup(undefined, { local, account: { ...ACCOUNT, workspaces: [] } });
    expect(await screen.findByRole("heading", { name: "No workspace yet" })).toBeTruthy();
    expect([rows.swept, rows.spared]).toEqual([[null], [["u_other"]]]);
    // Nor is it theirs to clear when this person signs out.
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("heading", { name: "Sign in" })).toBeTruthy();
    expect(rows.spared.at(-1)).toEqual(["u_other"]);
  });

  it("lists several refusals oldest first, keeps one entry for a change refused twice, and empties with the last dismissal", async () => {
    const { rows } = setup();
    await waitFor(() => expect(links()).toEqual(["Alpha", "Beta"]));
    await act(() => rows.latest().refuse([refusal({ id: "o_2", at: "2026-12-08T11:00:00.000Z", op: "PUT", rowId: "p_new", data: { title: "" }, status: "expired" })]));
    await act(() => rows.latest().refuse([refusal({ id: "o_1" }), refusal({ id: "o_1", status: "skipped:dependency" })]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    await waitFor(() => expect(within(list).getAllByRole("listitem")).toHaveLength(2));
    const items = within(list).getAllByRole("listitem").map((li) => li.textContent);
    expect(items[0]).toContain("Renaming “Alpha” to “Alpha plan”");
    expect(items[0]).toContain("An earlier change to the same page wasn't saved.");
    expect(items[1]).toContain("New page “Untitled”");
    expect(items[1]).toContain("It was made more than 30 days ago.");
    for (const button of within(list).getAllByRole("button")) fireEvent.click(button);
    await waitFor(() => expect(unsavedList()).toBeNull());
  });

  it("names a refused change by the trash's title when the page is in the trash", async () => {
    const { rows } = setup([page({ id: "p_a", title: "Alpha", trashedAt: "2026-12-08T00:00:00Z" }), page({ id: "p_b", title: "Beta" })]);
    await waitFor(() => expect(links()).toEqual(["Beta"]));
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    await screen.findByRole("list", { name: "Trash" });
    await act(() => rows.latest().refuse([refusal({ data: { trashed_at: null }, status: "rejected:not_found" })]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    await waitFor(() => expect(within(list).getByRole("listitem").textContent).toContain("Restoring “Alpha”"));
    expect(within(list).getByText("The page isn't in the workspace any more.")).toBeTruthy();
  });

  it("a rename typed before a page's creation reached the server queues behind it", async () => {
    const { rows, visited } = setup();
    fireEvent.click(await screen.findByRole("button", { name: "+ New page" }));
    await waitFor(() => expect(visited).toHaveLength(1));
    const id = rows.latest().queue[0]!.id;
    await act(() => rows.latest().writes.rename(id, "Notes"));
    expect(rows.latest().queue).toEqual([
      { op: "PUT", id },
      { op: "PATCH", id },
    ]);
    // A change to a page the device doesn't hold changes nothing, so nothing is queued.
    await act(() => rows.latest().writes.rename("p_nowhere", "Lost"));
    expect(rows.latest().queue).toHaveLength(2);
  });
});

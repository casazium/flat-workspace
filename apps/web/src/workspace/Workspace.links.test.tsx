// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { LINK_TOKEN } from "../links/token.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * Read-only links in the share dialog, in the workspace (M2 PR 12c): made and revoked on the device for the queue, the
 * URL shown once, links from other devices and pages above, the workspace's switch, and write failures.
 */
afterEach(cleanup);

const ORIGIN = "https://ws.example.test";
const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });
const PAGES = [page({ id: "p_top", title: "Top" }), page({ id: "p_a", title: "Alpha", parentId: "p_top" })];
function setup(account: Account = as("member")) {
  const { api, rows } = fakeWorld(PAGES, account);
  render(<Workspace api={api} connect={fakeConnector().connect} rows={rows} path="/p/p_a" navigate={() => {}} origin={ORIGIN} />);
  return { rows };
}
async function openDialog() {
  fireEvent.click(await screen.findByRole("button", { name: "Share" }));
  return within((await screen.findByRole("dialog", { name: "Share “Alpha”" })) as HTMLElement);
}
const linkField = (d: ReturnType<typeof within>) => d.queryByRole("textbox", { name: "Link" }) as HTMLInputElement | null;

describe("positive", () => {
  it("makes a link on the device, shows its URL once, and lists it", async () => {
    const { rows } = setup();
    const d = await openDialog();
    fireEvent.click(d.getByRole("button", { name: "Make a link" }));
    const url = ((await d.findByRole("textbox", { name: "Link" })) as HTMLInputElement).value;
    expect(url.startsWith(`${ORIGIN}/s/`)).toBe(true);
    expect(url.slice(`${ORIGIN}/s/`.length)).toMatch(LINK_TOKEN);
    const db = rows.latest().db;
    const [row] = db.prepare("SELECT id, page_id, workspace_id, created_by, token_hash FROM page_link").all() as Array<Record<string, string>>;
    expect(row).toMatchObject({ page_id: "p_a", workspace_id: "w_1", created_by: "u_1" });
    expect(row!["token_hash"]).toMatch(/^[0-9a-f]{64}$/);
    // The token itself is stored nowhere on the device.
    expect(JSON.stringify(db.prepare("SELECT * FROM page_link").all())).not.toContain(url.slice(-43));
    expect(rows.latest().queue).toEqual([{ op: "PUT", id: row!["id"] }]);
    await waitFor(() => expect(d.getByRole("list", { name: "Links to this page" }).textContent).toContain("Link made by you, just now"));

    // Closed and opened again, the URL is gone for good.
    fireEvent.click(d.getByRole("button", { name: "Done" }));
    const again = await openDialog();
    expect(linkField(again)).toBeNull();
    expect(again.getByRole("button", { name: "Replace link" })).toBeTruthy();
  });

  it("replaces a link, revoking the old one in the same write, and revokes one on its own", async () => {
    const { rows } = setup(as("owner"));
    await waitFor(() => expect(rows.made).toHaveLength(1));
    act(() => rows.latest().put("page_link", { id: "l_old", page_id: "p_a", workspace_id: "w_1", created_by: "u_1", created_at: "2026-12-01T00:00:00.000Z", revoked_at: null, last_viewed_at: null }));
    const d = await openDialog();
    fireEvent.click(await d.findByRole("button", { name: "Replace link" }));
    await d.findByRole("textbox", { name: "Link" });
    const queue = rows.latest().queue;
    expect(queue[0]).toEqual({ op: "PATCH", id: "l_old" });
    expect(queue[1]!.op).toBe("PUT");
    await waitFor(() => expect(d.getAllByRole("button", { name: /^Revoke/ })).toHaveLength(1));
    fireEvent.click(d.getByRole("button", { name: "Revoke the link made by you" }));
    await waitFor(() => expect(d.getByText("No link to this page.")).toBeTruthy());
    expect(rows.latest().queue.map((q) => q.op)).toEqual(["PATCH", "PUT", "PATCH"]);
  });

  it("shows links another device made, and ones on the page above, as they arrive", async () => {
    const { rows } = setup();
    const d = await openDialog();
    act(() =>
      rows.latest().batch(() => {
        rows.latest().put("profile", { id: "u_bo", name: "Bo" });
        rows.latest().put("workspace_member", { id: "u_bo:w_1", workspace_id: "w_1", user_id: "u_bo", role: "member" });
        rows.latest().put("page_link", { id: "l_up", page_id: "p_top", workspace_id: "w_1", created_by: "u_bo", created_at: "2026-12-01T00:00:00.000Z", revoked_at: null, last_viewed_at: null });
      }),
    );
    await waitFor(() => expect(d.getByRole("list", { name: "Links through pages above" }).textContent).toBe("Also open to anyone with the link to “Top”, made by Bo"));
  });
});

describe("negative", () => {
  it("offers no link while links are off in the workspace", async () => {
    const { rows } = setup();
    await waitFor(() => expect(rows.made).toHaveLength(1));
    act(() => rows.latest().put("workspace", { id: "w_1", name: "Studio", links_enabled: 0 }));
    const d = await openDialog();
    await d.findByText("Links are turned off in this workspace, so no link to its pages opens.");
    expect(d.queryByRole("button", { name: "Make a link" })).toBeNull();
  });

  it("shows the error and no URL when the link can't be written", async () => {
    const { rows } = setup();
    const d = await openDialog();
    rows.latest().failNextWrite();
    fireEvent.click(d.getByRole("button", { name: "Make a link" }));
    expect(await screen.findByText("the database is closed")).toBeTruthy();
    expect(linkField(d)).toBeNull();
    expect(rows.latest().queue).toEqual([]);
  });

  it("gives a guest no share dialog, so no way to make links", async () => {
    const { rows } = setup(as("guest"));
    await waitFor(() => expect(rows.made).toHaveLength(1));
    expect(await screen.findByLabelText("Page title")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Make a link" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("keeps a new link on the screen through a press beside the dialog, until it's copied", async () => {
    setup();
    const d = await openDialog();
    const beside = () => fireEvent.mouseDown(document.querySelector(".dialog-backdrop")!);
    fireEvent.click(d.getByRole("button", { name: "Make a link" }));
    const field = await d.findByRole("textbox", { name: "Link" });
    beside();
    expect(linkField(d)).toBe(field);
    // Copied by hand, with the keyboard.
    fireEvent.copy(field);
    beside();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("drops a revoked link from the list when the server's copy arrives, even one made here", async () => {
    const { rows } = setup();
    const d = await openDialog();
    fireEvent.click(d.getByRole("button", { name: "Make a link" }));
    await d.findByRole("textbox", { name: "Link" });
    const { id } = (rows.latest().db.prepare("SELECT id FROM page_link").all() as Array<{ id: string }>)[0]!;
    act(() => rows.latest().put("page_link", { id, page_id: "p_a", workspace_id: "w_1", created_by: "u_1", created_at: "2026-12-09T00:00:00.000Z", revoked_at: "2026-12-09T00:01:00.000Z", last_viewed_at: null }));
    await waitFor(() => expect(d.getByText("No link to this page.")).toBeTruthy());
    // The URL shown stays until the dialog closes; the list says the link is gone.
    expect(linkField(d)).not.toBeNull();
  });
});

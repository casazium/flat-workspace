// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { findSettingsLink, settingsLink, settingsListed } from "../ui/testing.ts";
import type { Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { LINKS_PATH, MEMBERS_PATH, SETTINGS_PATH } from "./settings.ts";
import { Workspace } from "./Workspace.tsx";

/**
 * The workspace's links in the workspace (M2 PR 12d): the Links screen for owners and admins on synced rows, its
 * switch and revocations queued from the device, and the members screen keeping a person's links.
 */
afterEach(cleanup);

const as = (role: Account["workspaces"][number]["role"]): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }] });
function setup(role: Account["workspaces"][number]["role"] = "owner", path = LINKS_PATH) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], as(role));
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />;
  const rendered = render(view(path));
  return { rows, visited, go: (at: string) => rendered.rerender(view(at)) };
}
/** Bo, a member with two live links and one revoked, as the server's sync would put them on the device. */
async function bo(service: ReturnType<typeof setup>["rows"]) {
  await waitFor(() => expect(service.made).toHaveLength(1));
  const rows = service.latest();
  const link = (id: string, revoked: string | null) => ({ id, page_id: "p_a", workspace_id: "w_1", created_by: "u_2", created_at: `2026-12-0${id.length}T00:00:00.000Z`, revoked_at: revoked, last_viewed_at: null });
  act(() =>
    rows.batch(() => {
      rows.put("workspace_member", { id: "u_2:w_1", workspace_id: "w_1", user_id: "u_2", role: "member" });
      rows.put("profile", { id: "u_2", name: "Bo" });
      rows.put("page_link", link("l_1", null));
      rows.put("page_link", link("l_22", null));
      rows.put("page_link", link("l_333", "2026-12-08T00:00:00.000Z"));
    }),
  );
}
const items = (name: string) =>
  within(screen.getByRole("list", { name }))
    .queryAllByRole("listitem")
    .map((li) => li.querySelector(".name")!.textContent);

describe("positive", () => {
  it("lists the workspace's links from the list of Settings, and revokes one for the queue", async () => {
    const { visited } = setup("owner", SETTINGS_PATH);
    const link = await findSettingsLink("Shared links");
    fireEvent.click(link);
    expect(visited).toEqual([LINKS_PATH]);
    cleanup();
    const t = setup("admin");
    await bo(t.rows);
    await waitFor(() => expect(items("Live links")).toHaveLength(2));
    expect(items("Revoked links")).toHaveLength(1);
    expect(items("Live links")[0]).toMatch(/^Alpha made by Bo on /);
    fireEvent.click(screen.getAllByRole("button", { name: /^Revoke the link to Alpha/ })[0]!);
    await waitFor(() => expect(items("Live links")).toHaveLength(1));
    expect(t.rows.latest().queue).toEqual([{ op: "PATCH", id: "l_22" }]);
  });

  it("switches links off and back on for the queue, and follows a switch made elsewhere", async () => {
    const { rows } = setup();
    const box = (await screen.findByRole("checkbox", { name: "Let members share pages by link" })) as HTMLInputElement;
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(false));
    fireEvent.click(box);
    await waitFor(() => expect(box.checked).toBe(true));
    expect(rows.latest().queue).toEqual([
      { op: "PATCH", id: "w_1" },
      { op: "PATCH", id: "w_1" },
    ]);
    act(() => rows.latest().put("workspace", { id: "w_1", name: "Studio", links_enabled: 0 }));
    await waitFor(() => expect(box.checked).toBe(false));
  });

  it("keeps the links chosen when removing someone from the members screen", async () => {
    const { rows } = setup("owner", MEMBERS_PATH);
    await bo(rows);
    fireEvent.click(await screen.findByRole("button", { name: "Remove Bo" }));
    const d = within(screen.getByRole("alertdialog", { name: "Remove Bo" }));
    await waitFor(() => expect(d.getAllByRole("checkbox")).toHaveLength(2));
    fireEvent.click(d.getAllByRole("checkbox")[1]!);
    fireEvent.click(d.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(rows.latest().queue).toEqual([{ op: "DELETE", id: "u_2:w_1", keepLinks: ["l_1"] }]));
  });
});

describe("negative", () => {
  it("gives a member no Links link, and only a sentence at its address", async () => {
    setup("member", SETTINGS_PATH);
    await screen.findByRole("link", { name: "Alpha" });
    expect(settingsListed()).toContain("General");
    expect(settingsLink("Shared links")).toBeNull();
    cleanup();
    setup("member");
    expect(await screen.findByText(/Only the workspace's owners and admins manage its links/)).toBeTruthy();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("shows a refused or failed write, and a failed read", async () => {
    const { rows } = setup();
    const box = (await screen.findByRole("checkbox", { name: "Let members share pages by link" })) as HTMLInputElement;
    rows.latest().failNextWrite();
    fireEvent.click(box);
    expect((await screen.findByRole("alert")).textContent).toBe("the database is closed");
    expect(rows.latest().queue).toEqual([]);
    expect(box.checked).toBe(true);
    rows.latest().workspaceLinks = async () => Promise.reject(new Error("disk"));
    act(() => rows.latest().put("profile", { id: "u_9", name: "Nine" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Can't read the workspace's links. Reload the page to try again."));
  });
});

describe("edge cases", () => {
  it("shows Loading until the links are read, an empty list, and reads them again on coming back", async () => {
    const { rows, go } = setup();
    expect(screen.getByText(/Loading/)).toBeTruthy();
    expect(await screen.findByText("No live links.")).toBeTruthy();
    go("/p/p_a");
    await waitFor(() => expect(screen.queryByText("No live links.")).toBeNull());
    await bo(rows);
    go(LINKS_PATH);
    // Not the list read last time, but Loading until it is read again.
    expect(screen.getByText(/Loading/)).toBeTruthy();
    await waitFor(() => expect(items("Live links")).toHaveLength(2));
  });

  it("opens a link's page from the list", async () => {
    const { rows, visited } = setup();
    await bo(rows);
    await waitFor(() => expect(items("Live links")).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("link", { name: "Alpha" }).find((a) => a.closest(".workspace-links") !== null)!);
    expect(visited).toEqual(["/p/p_a"]);
  });
});

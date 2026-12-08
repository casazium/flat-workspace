// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeRows } from "../rows/testing.ts";
import type { Unsaved } from "../rows/writes.ts";
import { ApiError, type Account } from "./api.ts";
import { ACCOUNT, fakeConnector, fakeWorld, page } from "./testing.ts";
import { MEMBERS_PATH, Workspace } from "./Workspace.tsx";

/**
 * The members screen in the workspace (M2 PR 11a): who sees it, role changes and removals written on the device and
 * queued, refusals in the "couldn't save" list, invites, and the app following the person's own role.
 */
afterEach(cleanup);

const as = (role: Account["workspaces"][number]["role"], more: Account["workspaces"] = []): Account => ({ ...ACCOUNT, workspaces: [{ id: "w_1", name: "Studio", role }, ...more] });
function setup(account: Account = as("owner"), path = MEMBERS_PATH) {
  const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], account);
  const visited: string[] = [];
  const view = (at: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={at} navigate={(p) => visited.push(p)} />;
  const rendered = render(view(path));
  return { api, rows, visited, go: (at: string) => rendered.rerender(view(at)) };
}
/** Bo, a member, and Gus, a guest, as the server's sync would put them on the device, once it has opened the rows. */
async function others(service: { made: unknown[]; latest: () => FakeRows }) {
  await waitFor(() => expect(service.made).toHaveLength(1));
  const rows = service.latest();
  act(() =>
    rows.batch(() => {
      rows.put("workspace_member", { id: "u_2:w_1", workspace_id: "w_1", user_id: "u_2", role: "member" });
      rows.put("profile", { id: "u_2", name: "Bo" });
      rows.put("workspace_member", { id: "u_3:w_1", workspace_id: "w_1", user_id: "u_3", role: "guest" });
      rows.put("profile", { id: "u_3", name: "Gus" });
    }),
  );
}
const sidebar = () => screen.getByRole("navigation", { name: "Pages" });
const membersLink = () => within(sidebar()).queryByRole("link", { name: "Members" });
const names = () =>
  within(screen.getByRole("list", { name: "Members" }))
    .queryAllByRole("listitem")
    .map((li) => li.querySelector(".name")!.textContent);
/** The person's own role, changed as a sync would; waits until the workspace has read it back. */
const setOwnRole = (rows: FakeRows, role: string, workspaceId = "w_1") =>
  act(async () => rows.put("workspace_member", { id: `m_${workspaceId}_u_1`, workspace_id: workspaceId, user_id: "u_1", role }));

describe("positive", () => {
  it("shows an owner the workspace's members, and writes a role change and a removal on the device for the queue", async () => {
    const { rows } = setup();
    await waitFor(() => expect(membersLink()).not.toBeNull());
    await others(rows);
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]));
    fireEvent.change(screen.getByLabelText("Role of Bo"), { target: { value: "admin" } });
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]));
    await waitFor(() => expect((screen.getByLabelText("Role of Bo") as HTMLSelectElement).value).toBe("admin"));
    fireEvent.click(screen.getByRole("button", { name: "Remove Gus" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "Remove Gus" })).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo"]));
    expect(rows.latest().queue).toEqual([
      { op: "PATCH", id: "u_2:w_1" },
      { op: "DELETE", id: "u_3:w_1" },
    ]);
  });

  it("makes an invite link for the workspace in use, with the role chosen, and copies it with the browser's clipboard", async () => {
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => void copied.push(text) }, configurable: true });
    try {
      const { api } = setup(as("admin"));
      fireEvent.change(await screen.findByLabelText("Invite as"), { target: { value: "guest" } });
      fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
      const link = ((await screen.findByLabelText("Invite link")) as HTMLInputElement).value;
      expect(link).toMatch(/^http:\/\/localhost:4320\/invite#secret-/);
      expect(api.calls).toEqual(["invite w_1 guest"]);
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      await screen.findByRole("button", { name: "Copied" });
      expect(copied).toEqual([link]);
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    }
  });

  it("opens the screen from the sidebar's Members link, and follows a member made an admin elsewhere", async () => {
    const { rows, visited, go } = setup(as("member"), "/");
    await waitFor(() => expect(within(sidebar()).getByRole("link", { name: "Alpha" })).toBeTruthy());
    expect(membersLink()).toBeNull();
    await setOwnRole(rows.latest(), "admin");
    await waitFor(() => expect(membersLink()).not.toBeNull());
    fireEvent.click(membersLink()!);
    expect(visited).toEqual([MEMBERS_PATH]);
    go(MEMBERS_PATH);
    expect(await screen.findByRole("heading", { name: "Members of Studio" })).toBeTruthy();
    expect(membersLink()!.getAttribute("aria-current")).toBe("page");
  });
});

describe("negative", () => {
  it("gives a member no Members link, and only a sentence at its address", async () => {
    setup(as("member"));
    expect(await screen.findByText("Only the workspace's owners and admins manage its members.")).toBeTruthy();
    expect(membersLink()).toBeNull();
    expect(screen.queryByRole("list", { name: "Members" })).toBeNull();
  });

  it("lists a role change the server refused by the person's name, with the reason", async () => {
    const { rows } = setup();
    await others(rows);
    await waitFor(() => expect(names()).toContain("Bo"));
    const refused: Unsaved = { id: "o_1", table: "workspace_member", rowId: "u_2:w_1", op: "PATCH", data: { role: "owner" }, status: "rejected:forbidden", reason: "only owners change owners", at: "2026-12-08T00:00:00Z" };
    await act(() => rows.latest().refuse([refused]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByRole("listitem").textContent).toContain("Making Bo an owner");
    expect(within(list).getByRole("listitem").textContent).toContain("You can't make this change.");
  });

  it("takes the screen away from an admin made a member while it's open, and shows an error when a change can't be written", async () => {
    const { rows } = setup(as("admin"));
    await others(rows);
    await waitFor(() => expect(names()).toContain("Bo"));
    rows.latest().failNextWrite();
    fireEvent.change(screen.getByLabelText("Role of Bo"), { target: { value: "guest" } });
    expect((await screen.findByRole("alert")).textContent).toBe("the database is closed");
    expect(rows.latest().queue).toEqual([]);
    await setOwnRole(rows.latest(), "member");
    expect(await screen.findByText("Only the workspace's owners and admins manage its members.")).toBeTruthy();
    expect(membersLink()).toBeNull();
  });
});

describe("edge cases", () => {
  it("follows the role of the workspace that's open only, and drops the last workspace's members on a switch", async () => {
    const { rows } = setup(as("owner", [{ id: "w_2", name: "Lab", role: "member" }]));
    await others(rows);
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]));
    // A change to the role in Lab leaves Studio's screen as it is.
    await setOwnRole(rows.latest(), "guest", "w_2");
    await waitFor(() => expect(within(sidebar()).getByRole("combobox", { name: "Workspace" })).toBeTruthy());
    expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]);
    await setOwnRole(rows.latest(), "admin", "w_2");
    fireEvent.change(within(sidebar()).getByRole("combobox", { name: "Workspace" }), { target: { value: "w_2" } });
    expect(names()).toEqual([]);
    // Lab's rows hold only Ada; none of Studio's members show while they are read, or after.
    await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Members of Lab");
  });

  it("names a removal the server refused even though the device no longer holds the person", async () => {
    const { rows } = setup();
    await others(rows);
    await waitFor(() => expect(names()).toContain("Gus"));
    await act(() => rows.latest().memberWrites.remove("u_3:w_1"));
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo"]));
    await act(() => rows.latest().refuse([{ id: "o_2", table: "workspace_member", rowId: "u_3:w_1", op: "DELETE", data: {}, status: "rejected:not_found", reason: null, at: "2026-12-08T00:00:00Z" }]));
    const list = await screen.findByRole("region", { name: "Couldn't save" });
    expect(within(list).getByRole("listitem").textContent).toContain("Removing someone from the workspace");
    expect(within(list).getByRole("listitem").textContent).toContain("They aren't in the workspace any more.");
  });

  it("offers no Copy button in a browser without a clipboard", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    setup();
    fireEvent.click(await screen.findByRole("button", { name: "Make an invite link" }));
    await screen.findByLabelText("Invite link");
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });

  it("says an invite needs a connection when the server can't be reached", async () => {
    const { api } = setup();
    api.createInvite = async () => Promise.reject(new ApiError(0, "can't reach the server"));
    fireEvent.click(await screen.findByRole("button", { name: "Make an invite link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Making an invite link needs a connection. Try again once you're online.");
  });
});

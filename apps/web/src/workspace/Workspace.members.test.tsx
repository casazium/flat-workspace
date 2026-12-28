// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickNow, settingsLink, settingsListed, workspacesListed } from "../ui/testing.ts";
import type { FakeRows } from "../rows/testing.ts";
import type { Unsaved } from "../rows/writes.ts";
import { ApiError, type Account, type PlanView } from "./api.ts";
import { ACCOUNT, BILLING_OFF, fakeConnector, fakeWorld, page } from "./testing.ts";
import { MEMBERS_PATH, PLAN_PATH, SETTINGS_PATH } from "./settings.ts";
import { MEMBERS_WAIT_MS, Workspace } from "./Workspace.tsx";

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
const membersLink = () => settingsLink("Members");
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

  it("lists the screen in Settings for a member made an admin elsewhere, and opens it", async () => {
    const { rows, visited, go } = setup(as("member"), SETTINGS_PATH);
    await waitFor(() => expect(within(sidebar()).getByRole("link", { name: "Alpha" })).toBeTruthy());
    expect(settingsListed()).toContain("General");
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
    expect(settingsListed()).toEqual(["General", "AI", "Import", "Export", "Connected AI tools"]);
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
  it("offers deleting the workspace under General to owners only, with a word about it under Billing, and deletes it with its name (M7 PR 4)", async () => {
    const { api, rows, go } = setup(as("owner"), "/");
    go(PLAN_PATH);
    await screen.findByText("To delete the workspace, open General in Settings.");
    expect(screen.queryByRole("button", { name: "Delete Studio…" })).toBeNull();
    go(SETTINGS_PATH);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Studio…" }));
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: "Studio" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete the workspace" }));
    expect(await screen.findByText(/Studio is deleted/)).toBeTruthy();
    expect(api.calls).toContain("delete workspace Studio");
    await setOwnRole(rows.latest(), "admin");
    await waitFor(() => expect(screen.queryByRole("region", { name: "Delete this workspace" })).toBeNull());
    expect(screen.getByRole("heading", { level: 1, name: "General" })).toBeTruthy();
    go(PLAN_PATH);
    expect(await screen.findByText(/is on/)).toBeTruthy();
    expect(screen.queryByText(/To delete the workspace/)).toBeNull();
  });

  it("shows the seats a Free plan has left, and the plan screen to owners from the sidebar (M7 PR 1)", async () => {
    const { api, rows, go } = setup(as("owner"), "/");
    api.plan = async () => ({
      plan: "free",
      name: "Free",
      source: "free",
      compedUntil: null,
      limits: { memberCap: 3, fairUseMembers: null, storageBytes: 2 * 1024 ** 3, historyDays: 7, managedAi: false },
      usage: { members: 2, guests: 1, storageBytes: 0, removedBytes: 0 },
      seatsLeft: 1,
      historyKeptDays: 7,
      over: [],
      billing: BILLING_OFF,
    });
    go(MEMBERS_PATH);
    await others(rows);
    // Ada and Bo are members; Gus, a guest, takes no seat.
    expect((await screen.findByText(/seat left/)).textContent).toBe("Free: 1 member seat left. Guests take no seat.");
    const link = settingsLink("Billing")!;
    expect(link.getAttribute("href")).toBe(PLAN_PATH);
    go(PLAN_PATH);
    expect((await screen.findByText(/is on/)).textContent).toBe("Studio is on Free.");
  });

  it("drops a plan's answer that comes after a switch of workspace or a demotion, and asks nothing for a member", async () => {
    const free: PlanView = {
      plan: "free",
      name: "Free",
      source: "free",
      compedUntil: null,
      limits: { memberCap: 3, fairUseMembers: null, storageBytes: 2 * 1024 ** 3, historyDays: 7, managedAi: false },
      usage: { members: 2, guests: 1, storageBytes: 0, removedBytes: 0 },
      seatsLeft: 1,
      historyKeptDays: 7,
      over: [],
      billing: BILLING_OFF,
    };
    const asked: Array<(view: PlanView) => void> = [];
    const { api, rows } = setup(as("owner", [{ id: "w_2", name: "Lab", role: "admin" }]), MEMBERS_PATH);
    // Set before the workspace has loaded, so Studio's question is the first.
    api.plan = () => new Promise((resolve) => asked.push(resolve));
    await others(rows);
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]));
    expect(asked.length).toBeGreaterThan(0);
    const before = asked.length;
    pickNow("Lab");
    await waitFor(() => expect(asked.length).toBeGreaterThan(before));
    // Lab's pages are still opened as this person's (decision 0121).
    expect([api.workspace(), api.person()]).toEqual(["w_2", "u_1"]);
    // Studio's answer, late: Lab says nothing of Studio's seats.
    for (const resolve of asked.slice(0, before)) await act(async () => resolve(free));
    expect(screen.queryByText(/seat/)).toBeNull();
    // Lab's answer comes while its admin is made a member: nothing either, and nothing more is asked.
    const lab = asked.length;
    await setOwnRole(rows.latest(), "member", "w_2");
    for (const resolve of asked.slice(before)) await act(async () => resolve(free));
    expect(screen.queryByText(/seat/)).toBeNull();
    expect(asked.length).toBe(lab);
  });

  it("shows an admin the Billing link and the seats, and no seats and no error when the plan can't be read", async () => {
    const { api, rows, go } = setup(as("admin"), "/");
    const plan = api.plan;
    api.plan = async () => ({ ...(await plan()), plan: "starter", name: "Starter", limits: { memberCap: 10, fairUseMembers: null, storageBytes: 50 * 1024 ** 3, historyDays: 30, managedAi: true } });
    go(MEMBERS_PATH);
    await others(rows);
    expect((await screen.findByText(/seats left/)).textContent).toBe("Starter: 8 member seats left. Guests take no seat.");
    expect(settingsLink("Billing")).not.toBeNull();
    cleanup();
    const failing = setup(as("owner"), "/");
    failing.api.plan = () => Promise.reject(new ApiError(0, "offline"));
    failing.go(MEMBERS_PATH);
    await others(failing.rows);
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]));
    await act(async () => {});
    expect(screen.queryByText(/seat/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers members no plan link and no plan screen", async () => {
    setup(as("member"), PLAN_PATH);
    expect((await screen.findByText(/see its plan/)).textContent).toBe("Only the workspace's owners and admins see its plan.");
    expect(settingsListed()).toContain("General");
    expect(settingsLink("Billing")).toBeNull();
  });

  it("follows the role of the workspace that's open only, and drops the last workspace's members on a switch", async () => {
    const { rows } = setup(as("owner", [{ id: "w_2", name: "Lab", role: "member" }]));
    await others(rows);
    await waitFor(() => expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]));
    // A change to the role in Lab leaves Studio's screen as it is.
    await setOwnRole(rows.latest(), "guest", "w_2");
    await waitFor(() => expect(workspacesListed()).toEqual(["Lab", "Studio *"]));
    expect(names()).toEqual(["Ada (you)", "Bo", "Gus"]);
    await setOwnRole(rows.latest(), "admin", "w_2");
    pickNow("Lab");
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

describe("edge cases: the buttons wait for what comes above them", () => {
  const buttons = () => [screen.queryByRole("button", { name: "Make an invite link" }), screen.queryByRole("button", { name: "Connect Slack" })].map((b) => b !== null);
  /** The members screen of a server with Slack, its plan's answers held until each is let go. */
  function held({ synced = true, members = true } = {}) {
    const asked: Array<{ resolve: (view: PlanView) => void; reject: (e: Error) => void }> = [];
    const { api, rows } = fakeWorld([page({ id: "p_a", title: "Alpha" })], as("owner"), { synced });
    // Without them, the device's first sync hasn't brought the membership yet.
    const made = rows.open;
    if (!members)
      rows.open = (...args) => {
        const opened = made(...args);
        rows.latest().remove("workspace_member", "m_w_1_u_1");
        return opened;
      };
    const plan = api.plan;
    api.plan = () => new Promise((resolve, reject) => asked.push({ resolve, reject }));
    let slackAsked = 0;
    api.slack = async () => (slackAsked++, { available: true, connection: null });
    // The screen asks just after it shows, which a busy computer can put after the test has seen it.
    const request = async (nth?: number) => (await waitFor(() => expect(asked[nth ?? 0]).toBeDefined()), asked[nth ?? asked.length - 1]!);
    const answer = async (nth?: number) => {
      const { resolve } = await request(nth);
      const free = { ...(await plan()), name: "Free", limits: { memberCap: 3, fairUseMembers: null, storageBytes: 2 * 1024 ** 3, historyDays: 7, managedAi: false } };
      await act(async () => resolve(free));
    };
    const fail = async (nth?: number) => {
      const { reject } = await request(nth);
      await act(async () => reject(new ApiError(0, "offline")));
    };
    const view = (path: string) => <Workspace api={api} connect={fakeConnector().connect} rows={rows} path={path} navigate={() => {}} />;
    const open = () => {
      const rendered = render(view(MEMBERS_PATH));
      return { go: (path: string) => rendered.rerender(view(path)) };
    };
    return { rows, asked, open, answer, fail, slackAsked: () => slackAsked };
  }

  it("shows the members but no button below them until the plan has answered, then every button at once", async () => {
    const s = held();
    s.open();
    await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
    expect(buttons()).toEqual([false, false]);
    expect(s.slackAsked()).toBe(0);
    await s.answer();
    expect(screen.getByText("Free: 2 member seats left. Guests take no seat.")).toBeTruthy();
    await waitFor(() => expect(buttons()).toEqual([true, true]));
  });

  it("shows the buttons without the seats when the plan can't be read, so inviting never depends on it", async () => {
    const s = held();
    s.open();
    await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
    expect(buttons()).toEqual([false, false]);
    await s.fail();
    await waitFor(() => expect(buttons()).toEqual([true, true]));
    expect(screen.queryByText(/seat/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("waits for the members too, when the plan answers before a new device has them", async () => {
    const s = held({ synced: false, members: false });
    s.open();
    await screen.findByRole("heading", { name: "Members of Studio" });
    await s.answer();
    expect(names()).toEqual([]);
    expect(buttons()).toEqual([false, false]);
    await setOwnRole(s.rows.latest(), "owner");
    await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
    await waitFor(() => expect(buttons()).toEqual([true, true]));
  });

  it("waits again each time the screen opens, and not for an answer or a failure left over from before", async () => {
    const s = held();
    const { go } = s.open();
    await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
    await s.answer();
    await waitFor(() => expect(buttons()).toEqual([true, true]));
    // Away and back: the plan may have changed, so it's asked for again.
    for (const late of ["fail", "answer"] as const) {
      go(SETTINGS_PATH);
      go(MEMBERS_PATH);
      const before = s.asked.length - 1;
      expect(buttons()).toEqual([false, false]);
      go(SETTINGS_PATH);
      go(MEMBERS_PATH);
      expect(s.asked).toHaveLength(before + 2);
      await s[late](before);
      expect(buttons()).toEqual([false, false]);
      await s.answer();
      await waitFor(() => expect(buttons()).toEqual([true, true]));
    }
  });

  it("stops waiting after a while for a plan that never answers, and leaves out one that answers after that", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const s = held();
      s.open();
      await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
      await act(() => vi.advanceTimersByTimeAsync(MEMBERS_WAIT_MS / 2));
      expect(buttons()).toEqual([false, false]);
      await act(() => vi.advanceTimersByTimeAsync(MEMBERS_WAIT_MS / 2 + 100));
      expect(buttons()).toEqual([true, true]);
      await s.answer();
      expect(screen.queryByText(/seat/)).toBeNull();
      expect(buttons()).toEqual([true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting for members that never come, as when the sync can't be reached, so inviting still works", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const s = held({ synced: false, members: false });
      s.open();
      await screen.findByRole("heading", { name: "Members of Studio" });
      await s.answer();
      expect(buttons()).toEqual([false, false]);
      await act(() => vi.advanceTimersByTimeAsync(MEMBERS_WAIT_MS + 100));
      expect(names()).toEqual([]);
      expect(buttons()).toEqual([true, true]);
      expect(screen.queryByText(/seat/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
      expect(await screen.findByLabelText("Invite link")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes an answer that isn't a plan, as a proxy's page is, for none", async () => {
    const s = held();
    s.open();
    await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
    await act(async () => s.asked.at(-1)!.resolve(null as unknown as PlanView));
    await waitFor(() => expect(buttons()).toEqual([true, true]));
    expect(screen.queryByText(/seat/)).toBeNull();
  });

  it("keeps the buttons where they are when an owner is made an admin, and asks for the plan no more", async () => {
    const s = held();
    s.open();
    await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
    await s.answer();
    await waitFor(() => expect(buttons()).toEqual([true, true]));
    const slack = screen.getByRole("button", { name: "Connect Slack" });
    const asked = s.asked.length;
    await setOwnRole(s.rows.latest(), "admin");
    await waitFor(() => expect([...(screen.getByLabelText("Invite as") as HTMLSelectElement).options].map((o) => o.value)).toEqual(["admin", "member", "guest"]));
    expect(screen.getByRole("button", { name: "Connect Slack" })).toBe(slack);
    expect(s.asked).toHaveLength(asked);
  });

  it("waits its full time on every visit, whether the last one waited it out or was cut short", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const s = held();
      const { go } = s.open();
      await waitFor(() => expect(names()).toEqual(["Ada (you)"]));
      await act(() => vi.advanceTimersByTimeAsync(MEMBERS_WAIT_MS + 100));
      expect(buttons()).toEqual([true, true]);
      go(SETTINGS_PATH);
      go(MEMBERS_PATH);
      expect(buttons()).toEqual([false, false]);
      // Left two thirds of the way through: that visit's timer would end this one's wait early.
      await act(() => vi.advanceTimersByTimeAsync((MEMBERS_WAIT_MS * 2) / 3));
      go(SETTINGS_PATH);
      go(MEMBERS_PATH);
      await act(() => vi.advanceTimersByTimeAsync((MEMBERS_WAIT_MS * 2) / 3));
      expect(buttons()).toEqual([false, false]);
      await act(() => vi.advanceTimersByTimeAsync(MEMBERS_WAIT_MS / 2));
      expect(buttons()).toEqual([true, true]);
    } finally {
      vi.useRealTimers();
    }
  });
});

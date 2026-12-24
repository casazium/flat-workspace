// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { MemberRow } from "../rows/queries.ts";
import { ApiError, type Invite, type Role } from "./api.ts";
import { canManage, Members, personName, rolesFor, type MembersProps } from "./Members.tsx";

/** The members screen on its own (M2 PR 11a); Workspace.members.test.tsx runs it in the workspace on synced rows. */
afterEach(cleanup);

const PEOPLE: MemberRow[] = [
  { id: "u_o:w_1", userId: "u_o", name: "Olu", role: "owner" },
  { id: "u_a:w_1", userId: "u_a", name: "Ada", role: "admin" },
  { id: "u_m:w_1", userId: "u_m", name: "Bo", role: "member" },
  { id: "u_g:w_1", userId: "u_g", name: "Gus", role: "guest" },
];
const INVITE: Invite = { invite: { id: "inv_1", role: "member", expiresAt: "2026-12-15T12:00:00.000Z" }, link: "https://app.test/invite#secret" };

/** `clipboard: false` renders the screen as a browser without a clipboard would. */
function setup(over: Partial<MembersProps> = {}, { clipboard = true } = {}) {
  const calls: string[] = [];
  const props: MembersProps = {
    workspaceName: "Studio",
    members: PEOPLE,
    me: { id: "u_o", role: "owner" },
    onSetRole: (id, role) => calls.push(`role ${id} ${role}`),
    onRemove: (id) => calls.push(`remove ${id}`),
    createInvite: async (role) => {
      calls.push(`invite ${role}`);
      return { ...INVITE, invite: { ...INVITE.invite, role } };
    },
    copy: async (text) => void calls.push(`copy ${text}`),
    ...over,
  };
  if (!clipboard) delete props.copy;
  const view = render(<Members {...props} />);
  return { calls, rerender: (more: Partial<MembersProps>) => view.rerender(<Members {...props} {...more} />) };
}
const list = () => screen.getByRole("list", { name: "Members" });
const rowOf = (name: string) => within(list()).getAllByRole("listitem").find((li) => li.textContent?.startsWith(name))!;
const inviteRole = () => screen.getByLabelText("Invite as") as HTMLSelectElement;
const options = (select: HTMLSelectElement) => [...select.options].map((o) => o.value);

describe("positive", () => {
  it("lists everyone with their role, and lets an owner change anyone else's role, owners included", () => {
    const { calls } = setup();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Members of Studio");
    expect(within(list()).getAllByRole("listitem").map((li) => li.querySelector(".name")!.textContent)).toEqual(["Olu (you)", "Ada", "Bo", "Gus"]);
    const ada = screen.getByLabelText("Role of Ada") as HTMLSelectElement;
    expect(ada.value).toBe("admin");
    expect(options(ada)).toEqual(["owner", "admin", "member", "guest"]);
    fireEvent.change(ada, { target: { value: "owner" } });
    fireEvent.change(screen.getByLabelText("Role of Gus"), { target: { value: "member" } });
    expect(calls).toEqual(["role u_a:w_1 owner", "role u_g:w_1 member"]);
  });

  it("removes someone only once it's confirmed, saying what they lose and what stays", () => {
    const { calls } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Remove Bo" }));
    const ask = screen.getByRole("alertdialog", { name: "Remove Bo" });
    expect(ask.textContent).toContain("Bo loses access to Studio and every page in it.");
    expect(ask.textContent).toContain("Their Private pages are kept, unseen, for 30 days");
    expect(calls).toEqual([]);
    fireEvent.click(within(ask).getByRole("button", { name: "Remove" }));
    expect(calls).toEqual(["remove u_m:w_1"]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("makes a one-person invite link for the role chosen, shows when it stops working, and copies it", async () => {
    const { calls } = setup();
    expect(inviteRole().value).toBe("member");
    fireEvent.change(inviteRole(), { target: { value: "guest" } });
    fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
    const link = (await screen.findByLabelText("Invite link")) as HTMLInputElement;
    expect(link.value).toBe("https://app.test/invite#secret");
    // Focusing the field selects the whole link, ready to copy by hand.
    fireEvent.focus(link);
    expect([link.selectionStart, link.selectionEnd]).toEqual([0, link.value.length]);
    expect(screen.getByText(/Lets one person join as guest, until/).textContent).toContain(new Date("2026-12-15T12:00:00.000Z").toLocaleDateString(undefined, { dateStyle: "medium" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await screen.findByRole("button", { name: "Copied" });
    expect(calls).toEqual(["invite guest", "copy https://app.test/invite#secret"]);
  });
});

describe("negative", () => {
  it("lets an admin change neither an owner nor make one, and nobody change or remove themselves here", () => {
    setup({ me: { id: "u_a", role: "admin" } });
    expect(screen.queryByLabelText("Role of Olu")).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove Olu" })).toBeNull();
    expect(rowOf("Olu").querySelector(".role")!.textContent).toBe("Owner");
    expect(screen.queryByLabelText("Role of Ada")).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove Ada" })).toBeNull();
    expect(rowOf("Ada").textContent).toContain("(you)");
    expect(options(screen.getByLabelText("Role of Bo") as HTMLSelectElement)).toEqual(["admin", "member", "guest"]);
    expect(options(inviteRole())).toEqual(["admin", "member", "guest"]);
  });

  it("keeps the person when the removal is cancelled", () => {
    const { calls } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Remove Gus" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls).toEqual([]);
  });

  it("says an invite link needs a connection when offline, and passes on any other refusal, showing no link", async () => {
    let fail: Error = new ApiError(0, "can't reach the server");
    setup({
      createInvite: async () => {
        throw fail;
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Making an invite link needs a connection. Try again once you're online.");
    expect(screen.queryByLabelText("Invite link")).toBeNull();
    fail = new ApiError(403, "only owners can invite owners");
    fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Couldn't make an invite link: only owners can invite owners"));
  });

  it("takes away a link made earlier when a later one can't be made, so an old link isn't mistaken for the new one", async () => {
    let fail = false;
    setup({
      createInvite: async () => {
        if (fail) throw new ApiError(500, "server error");
        return INVITE;
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
    await screen.findByLabelText("Invite link");
    fail = true;
    fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
    await screen.findByRole("alert");
    expect(screen.queryByLabelText("Invite link")).toBeNull();
  });

  it("says so when the link can't be copied, and offers no Copy button without a clipboard", async () => {
    setup({
      copy: async () => {
        throw new Error("denied");
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't copy the link. Select it and copy it yourself.");
    cleanup();
    setup({}, { clipboard: false });
    fireEvent.click(screen.getByRole("button", { name: "Make an invite link" }));
    await screen.findByLabelText("Invite link");
    expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
  });
});

describe("edge cases", () => {
  it("decides who may manage whom as the server does, for every pair of roles", () => {
    const roles: Role[] = ["owner", "admin", "member", "guest"];
    const allowed = roles.flatMap((actor) => roles.filter((target) => canManage({ id: "u_me", role: actor }, { userId: "u_other", role: target })).map((target) => `${actor}>${target}`));
    expect(allowed).toEqual(["owner>owner", "owner>admin", "owner>member", "owner>guest", "admin>admin", "admin>member", "admin>guest"]);
    expect(canManage({ id: "u_me", role: "owner" }, { userId: "u_me", role: "owner" })).toBe(false);
    expect(rolesFor("owner")).toEqual(roles);
    expect(rolesFor("member")).toEqual(["admin", "member", "guest"]);
  });

  it("calls a person whose name hasn't arrived \"Someone\", keeps Unicode names whole, and lists an empty workspace", () => {
    expect(personName({ name: "  " })).toBe("Someone");
    setup({ members: [{ id: "u_x:w_1", userId: "u_x", name: "", role: "member" }, { id: "u_y:w_1", userId: "u_y", name: "日本語 🧪", role: "guest" }] });
    expect(screen.getByLabelText("Role of Someone")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove 日本語 🧪" })).toBeTruthy();
    cleanup();
    setup({ members: [] });
    expect(within(list()).queryAllByRole("listitem")).toEqual([]);
  });

  it("drops a link made for another role when the role changes, and makes no second request while one is out", async () => {
    let release: (i: Invite) => void = () => {};
    const { calls } = setup({
      createInvite: (role) => {
        calls.push(`invite ${role}`);
        return new Promise<Invite>((r) => (release = r));
      },
    });
    const make = screen.getByRole("button", { name: "Make an invite link" }) as HTMLButtonElement;
    fireEvent.click(make);
    expect(make.disabled).toBe(true);
    fireEvent.click(make);
    await act(async () => release(INVITE));
    expect(make.disabled).toBe(false);
    await screen.findByLabelText("Invite link");
    fireEvent.change(inviteRole(), { target: { value: "admin" } });
    expect(screen.queryByLabelText("Invite link")).toBeNull();
    expect(calls).toEqual(["invite member"]);
  });
});

describe("edge cases: seats (M7 PR 1)", () => {
  it("shows the member seats left, counting the members here and not guests", () => {
    setup({ seats: { plan: "Starter", cap: 10 } });
    expect(screen.getByText(/seats left/).textContent).toBe("Starter: 7 member seats left. Guests take no seat.");
    cleanup();
    setup({ seats: { plan: "Starter", cap: 4 } });
    expect(screen.getByText(/seat left/).textContent).toBe("Starter: 1 member seat left. Guests take no seat.");
  });

  it("says a full workspace has no seats, and nothing about seats without a cap or a plan", () => {
    setup({ seats: { plan: "Free", cap: 3 } });
    expect(screen.getByRole("status").textContent).toMatch(/^Free has no member seats left/);
    cleanup();
    setup({ seats: { plan: "Team", cap: null } });
    expect(screen.queryByText(/seat/)).toBeNull();
    cleanup();
    setup();
    expect(screen.queryByText(/seat/)).toBeNull();
  });

  it("says nothing of seats before the members have arrived, and announces taking the last one in the same place", () => {
    const view = setup({ seats: { plan: "Free", cap: 3 }, members: [] });
    expect(screen.queryByText(/seat/)).toBeNull();
    const status = screen.getByRole("status");
    const one = PEOPLE.filter((p) => p.role !== "guest").slice(0, 2);
    view.rerender({ members: one });
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Free: 1 member seat left. Guests take no seat.");
    view.rerender({ members: PEOPLE });
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toMatch(/^Free has no member seats left/);
  });
});

describe("edge cases: waiting for what comes above inviting", () => {
  const make = () => screen.queryByRole("button", { name: "Make an invite link" });

  it("lists the members but offers no invite and no seats while it waits, and both once it doesn't", () => {
    const view = setup({ waiting: true, seats: { plan: "Free", cap: 5 } });
    expect(within(list()).getAllByRole("listitem")).toHaveLength(4);
    expect([make(), screen.queryByRole("heading", { name: "Invite someone" }), screen.queryByLabelText("Invite as"), screen.queryByText(/seat/)]).toEqual([null, null, null, null]);
    view.rerender({ waiting: false });
    expect(make()).not.toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Free: 2 member seats left. Guests take no seat.");
  });

  it("offers an invite with no members and no plan once the wait is over, saying nothing of seats", async () => {
    const { calls } = setup({ members: [], waiting: false });
    expect(screen.queryByText(/seat/)).toBeNull();
    fireEvent.click(make()!);
    await screen.findByLabelText("Invite link");
    expect(calls).toEqual(["invite member"]);
  });

  it("keeps a link already made, and the role chosen, through another wait", async () => {
    const view = setup();
    fireEvent.change(inviteRole(), { target: { value: "guest" } });
    fireEvent.click(make()!);
    await screen.findByLabelText("Invite link");
    view.rerender({ waiting: true });
    expect(screen.queryByLabelText("Invite link")).toBeNull();
    view.rerender({ waiting: false });
    expect((screen.getByLabelText("Invite link") as HTMLInputElement).value).toBe(INVITE.link);
    expect(inviteRole().value).toBe("guest");
  });
});

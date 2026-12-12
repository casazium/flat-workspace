// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { MemberRow, ShareRow } from "../rows/queries.ts";
import { ShareDialog, type ShareDialogProps } from "./ShareDialog.tsx";

/** The share dialog on its own (M2 PR 11b); Workspace.share.test.tsx runs it in the workspace on synced rows. */
afterEach(cleanup);

const PEOPLE: MemberRow[] = [
  { id: "u_o:w_1", userId: "u_o", name: "Olu", role: "owner" },
  { id: "u_m:w_1", userId: "u_m", name: "Bo", role: "member" },
  { id: "u_g1:w_1", userId: "u_g1", name: "Gus", role: "guest" },
  { id: "u_g2:w_1", userId: "u_g2", name: "Ann", role: "guest" },
  { id: "u_g3:w_1", userId: "u_g3", name: "Cy", role: "guest" },
];
const share = (userId: string, name: string, level: "view" | "edit", over: Partial<ShareRow> = {}): ShareRow => ({
  id: `${userId}:p_1`,
  userId,
  name,
  role: "guest",
  level,
  fromId: "p_1",
  fromTitle: "Alpha",
  depth: 0,
  ...over,
});

function setup(over: Partial<ShareDialogProps> = {}) {
  const calls: string[] = [];
  const props: ShareDialogProps = {
    pageTitle: "Alpha",
    workspaceName: "Studio",
    shares: [],
    members: PEOPLE,
    manager: true,
    onSet: (user, level) => calls.push(`set ${user} ${level}`),
    onRemove: (user) => calls.push(`remove ${user}`),
    onClose: () => calls.push("close"),
    ...over,
  };
  const view = render(<ShareDialog {...props} />);
  return { calls, rerender: (more: Partial<ShareDialogProps>) => view.rerender(<ShareDialog {...props} {...more} />) };
}
const dialog = () => screen.getByRole("dialog", { name: "Share “Alpha”" });
const guest = () => screen.getByLabelText("Guest") as HTMLSelectElement;
const access = () => screen.getByLabelText("Access") as HTMLSelectElement;
const options = (select: HTMLSelectElement) => [...select.options].map((o) => o.textContent);
const rows = (name: string) =>
  within(screen.getByRole("list", { name }))
    .getAllByRole("listitem")
    .map((li) => li.textContent);

describe("positive", () => {
  it("says everyone but guests already has the page, and offers each guest not yet shared with", () => {
    setup({ shares: [share("u_g2", "Ann", "edit")] });
    expect(dialog()).toBeTruthy();
    expect(screen.getByText(/Everyone in Studio except guests already sees and edits this page/)).toBeTruthy();
    expect(options(guest())).toEqual(["Gus", "Cy"]);
    expect(options(access())).toEqual(["Can view", "Can comment", "Can edit"]);
  });

  it("shares with the chosen guest at the chosen level", () => {
    const { calls } = setup();
    fireEvent.change(guest(), { target: { value: "u_g3" } });
    fireEvent.change(access(), { target: { value: "edit" } });
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    // With nothing chosen, the first guest at view.
    fireEvent.change(guest(), { target: { value: "u_g1" } });
    fireEvent.change(access(), { target: { value: "view" } });
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    expect(calls).toEqual(["set u_g3 edit", "set u_g1 view"]);
  });

  it("lists the page's own shares with a level to change and a way to stop each", () => {
    const { calls } = setup({ shares: [share("u_g2", "Ann", "edit"), share("u_g1", "Gus", "view")] });
    expect(rows("Shared with")).toEqual([expect.stringContaining("Ann"), expect.stringContaining("Gus")]);
    const annLevel = screen.getByLabelText("Access for Ann") as HTMLSelectElement;
    expect(annLevel.value).toBe("edit");
    expect((screen.getByLabelText("Access for Gus") as HTMLSelectElement).value).toBe("view");
    fireEvent.change(annLevel, { target: { value: "view" } });
    fireEvent.click(screen.getByRole("button", { name: "Stop sharing with Gus" }));
    expect(calls).toEqual(["set u_g2 view", "remove u_g1"]);
  });

  it("shows shares from pages above, by the page they're on, without controls", () => {
    setup({ shares: [share("u_g1", "Gus", "edit", { id: "u_g1:p_top", fromId: "p_top", fromTitle: "Top", depth: 2 })] });
    expect(screen.getByRole("heading", { name: "From pages above" })).toBeTruthy();
    expect(rows("Shared through pages above")).toEqual(["Gus can edit, through “Top”"]);
    expect(screen.queryByLabelText("Access for Gus")).toBeNull();
    // Inherited isn't direct: the guest can still be shared with here, at a higher level.
    expect(options(guest())).toContain("Gus");
    expect(screen.getByText("Not shared with any guests.")).toBeTruthy();
  });

  it("closes with Done and with Escape", () => {
    const { calls } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    fireEvent.keyDown(dialog(), { key: "Escape" });
    fireEvent.keyDown(dialog(), { key: "Enter" });
    expect(calls).toEqual(["close", "close"]);
  });
});

describe("negative", () => {
  it("offers no owner, admin or member, who already have the page, and points at Members when there are no guests", () => {
    setup({ members: PEOPLE.filter((m) => m.role !== "guest") });
    expect(screen.queryByLabelText("Guest")).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(screen.getByText("There are no guests in this workspace yet. Invite one from Members.")).toBeTruthy();
  });

  it("tells a member who can't invite that an owner or admin can", () => {
    setup({ members: [], manager: false });
    expect(screen.getByText("There are no guests in this workspace yet. An owner or admin can invite one.")).toBeTruthy();
  });

  it("says so when every guest already has a share here, rather than offering one twice", () => {
    setup({ shares: [share("u_g1", "Gus", "view"), share("u_g2", "Ann", "view"), share("u_g3", "Cy", "edit")] });
    expect(screen.queryByLabelText("Guest")).toBeNull();
    expect(screen.getByText("Every guest in the workspace is already on this list.")).toBeTruthy();
  });

  it("marks a share that no longer does anything: with someone now a member or above, or no longer in the workspace", () => {
    setup({ shares: [share("u_m", "Bo", "view", { role: "member" }), share("u_o", "Olu", "view", { role: "owner" }), share("u_x", "Zed", "edit", { role: null }), share("u_g1", "Gus", "view")] });
    expect(rows("Shared with")).toEqual([
      expect.stringContaining("Bo (sees every page already)"),
      expect.stringContaining("Olu (sees every page already)"),
      expect.stringContaining("Zed (not in the workspace)"),
      expect.not.stringContaining("("),
    ]);
    // Both can still be stopped.
    expect(screen.getByRole("button", { name: "Stop sharing with Zed" })).toBeTruthy();
  });
});

describe("edge cases", () => {
  it("names an untitled page and a person without a name as the rest of the app does, and keeps Unicode whole", () => {
    setup({
      pageTitle: "  ",
      shares: [share("u_g1", "", "view"), share("u_g2", "日本語 🧪", "edit", { id: "u_g2:p_0", fromTitle: "", depth: 1 })],
    });
    expect(screen.getByRole("dialog", { name: "Share “Untitled”" })).toBeTruthy();
    expect(screen.getByLabelText("Access for Someone")).toBeTruthy();
    expect(rows("Shared through pages above")).toEqual(["日本語 🧪 can edit, through “Untitled”"]);
  });

  it("falls back to the first guest left when the chosen one is shared with, or leaves, while the dialog is open", () => {
    const { calls, rerender } = setup();
    fireEvent.change(guest(), { target: { value: "u_g3" } });
    rerender({ shares: [share("u_g3", "Cy", "view")] });
    expect(guest().value).toBe("u_g1");
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    rerender({ shares: [share("u_g3", "Cy", "view")], members: PEOPLE.filter((m) => m.userId !== "u_g1") });
    expect(guest().value).toBe("u_g2");
    expect(calls).toEqual(["set u_g1 view"]);
  });

  it("offers the one guest there is, and lists a share both here and from above in both places", () => {
    const { calls } = setup({
      members: [PEOPLE[2]!],
      shares: [share("u_g1", "Gus", "view"), share("u_g1", "Gus", "edit", { id: "u_g1:p_top", fromTitle: "Top", depth: 1 })],
    });
    expect(screen.getByText("Every guest in the workspace is already on this list.")).toBeTruthy();
    expect(rows("Shared with")).toHaveLength(1);
    expect(rows("Shared through pages above")).toEqual(["Gus can edit, through “Top”"]);
    setup({ members: [PEOPLE[2]!] });
    expect(options(screen.getAllByLabelText("Guest")[0] as HTMLSelectElement)).toEqual(["Gus"]);
    expect(calls).toEqual([]);
  });
});

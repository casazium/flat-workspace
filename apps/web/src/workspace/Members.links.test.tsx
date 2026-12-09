// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { MemberRow, WorkspaceLinkRow } from "../rows/queries.ts";
import { Members, type MembersProps } from "./Members.tsx";

/**
 * Keeping a person's links on the members screen (M2 PR 12d): removing someone, or making them a guest, revokes their
 * live links unless an owner or admin keeps them.
 */
afterEach(cleanup);

const PEOPLE: MemberRow[] = [
  { id: "u_me:w_1", userId: "u_me", name: "Olu", role: "owner" },
  { id: "u_b:w_1", userId: "u_b", name: "Bo", role: "member" },
  { id: "u_c:w_1", userId: "u_c", name: "Cy", role: "member" },
];
const link = (id: string, by: string, over: Partial<WorkspaceLinkRow> = {}): WorkspaceLinkRow => ({
  id,
  pageId: `p_${id}`,
  title: `Page ${id}`,
  trashed: false,
  createdBy: by,
  name: "",
  role: "member",
  createdAt: "2026-12-01T00:00:00.000Z",
  revokedAt: null,
  lastViewedAt: null,
  ...over,
});
const LINKS = [link("a", "u_b"), link("b", "u_b", { title: "" }), link("r", "u_b", { revokedAt: "2026-12-02T00:00:00.000Z" }), link("c", "u_c")];

function setup(over: Partial<MembersProps> = {}) {
  const calls: string[] = [];
  const props: MembersProps = {
    workspaceName: "Studio",
    members: PEOPLE,
    me: { id: "u_me", role: "owner" },
    onSetRole: (id, role, keep) => calls.push(`role ${id} ${role} [${keep.join(",")}]`),
    onRemove: (id, keep) => calls.push(`remove ${id} [${keep.join(",")}]`),
    createInvite: async () => Promise.reject(new Error("unused")),
    links: LINKS,
    ...over,
  };
  const view = render(<Members {...props} />);
  return { calls, rerender: (next: Partial<MembersProps>) => view.rerender(<Members {...props} {...next} />) };
}
const dialog = (name: string) => within(screen.getByRole("alertdialog", { name }));

describe("positive", () => {
  it("lists a removed person's live links to keep, and removes them keeping the ones chosen", () => {
    const t = setup();
    fireEvent.click(screen.getByRole("button", { name: "Remove Bo" }));
    const d = dialog("Remove Bo");
    expect(d.getByText(/Their 2 links stop working unless you keep them/)).toBeTruthy();
    expect(d.getAllByRole("checkbox").map((c) => c.parentElement!.textContent)).toEqual([" Keep the link to “Page a”", " Keep the link to “Untitled”"]);
    fireEvent.click(d.getByRole("checkbox", { name: "Keep the link to “Untitled”" }));
    fireEvent.click(d.getByRole("button", { name: "Remove" }));
    expect(t.calls).toEqual(["remove u_b:w_1 [b]"]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks before making someone with live links a guest, and keeps the links chosen", () => {
    const t = setup();
    fireEvent.change(screen.getByLabelText("Role of Cy"), { target: { value: "guest" } });
    expect(t.calls).toEqual([]);
    const d = dialog("Make Cy a guest");
    expect(d.getByText(/Their link stops working unless you keep it/)).toBeTruthy();
    fireEvent.click(d.getByRole("checkbox", { name: "Keep the link to “Page c”" }));
    fireEvent.click(d.getByRole("button", { name: "Make guest" }));
    expect(t.calls).toEqual(["role u_c:w_1 guest [c]"]);
  });
});

describe("negative", () => {
  it("cancels without changing anyone, and keeps nothing unless asked", () => {
    const t = setup();
    fireEvent.change(screen.getByLabelText("Role of Bo"), { target: { value: "guest" } });
    fireEvent.click(dialog("Make Bo a guest").getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Bo" }));
    fireEvent.click(dialog("Remove Bo").getByRole("button", { name: "Remove" }));
    expect(t.calls).toEqual(["remove u_b:w_1 []"]);
  });

  it("changes other roles at once, and makes someone without live links a guest at once", () => {
    const t = setup({ links: [link("r", "u_c", { revokedAt: "2026-12-02T00:00:00.000Z" })] });
    fireEvent.change(screen.getByLabelText("Role of Bo"), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText("Role of Cy"), { target: { value: "guest" } });
    expect(t.calls).toEqual(["role u_b:w_1 admin []", "role u_c:w_1 guest []"]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});

describe("edge cases", () => {
  it("shows no links to keep when the person has none, and starts each confirmation with none kept", () => {
    const t = setup({ links: [] });
    fireEvent.click(screen.getByRole("button", { name: "Remove Cy" }));
    expect(dialog("Remove Cy").queryByRole("checkbox")).toBeNull();
    fireEvent.click(dialog("Remove Cy").getByRole("button", { name: "Cancel" }));
    t.rerender({ links: LINKS });
    fireEvent.click(screen.getByRole("button", { name: "Remove Bo" }));
    fireEvent.click(dialog("Remove Bo").getByRole("checkbox", { name: "Keep the link to “Page a”" }));
    fireEvent.click(dialog("Remove Bo").getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Bo" }));
    expect(dialog("Remove Bo").getAllByRole("checkbox").every((c) => !(c as HTMLInputElement).checked)).toBe(true);
    // Kept, then let go again, a link isn't kept.
    fireEvent.click(dialog("Remove Bo").getByRole("checkbox", { name: "Keep the link to “Page a”" }));
    fireEvent.click(dialog("Remove Bo").getByRole("checkbox", { name: "Keep the link to “Untitled”" }));
    fireEvent.click(dialog("Remove Bo").getByRole("checkbox", { name: "Keep the link to “Page a”" }));
    fireEvent.click(dialog("Remove Bo").getByRole("button", { name: "Remove" }));
    expect(t.calls).toEqual(["remove u_b:w_1 [b]"]);
  });

  it("leaves out a kept link revoked while the confirmation was open, and names a page no longer here", () => {
    const t = setup({ links: [link("a", "u_b"), link("g", "u_b", { title: null })] });
    fireEvent.click(screen.getByRole("button", { name: "Remove Bo" }));
    expect(dialog("Remove Bo").getByRole("checkbox", { name: "Keep the link to a page no longer here" })).toBeTruthy();
    fireEvent.click(dialog("Remove Bo").getByRole("checkbox", { name: "Keep the link to “Page a”" }));
    fireEvent.click(dialog("Remove Bo").getByRole("checkbox", { name: "Keep the link to a page no longer here" }));
    t.rerender({ links: [link("a", "u_b", { revokedAt: "2026-12-09T00:00:00.000Z" }), link("g", "u_b", { title: null })] });
    fireEvent.click(dialog("Remove Bo").getByRole("button", { name: "Remove" }));
    expect(t.calls).toEqual(["remove u_b:w_1 [g]"]);
  });
});

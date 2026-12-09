// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Page } from "./api.ts";
import { MoveDialog, type MoveDialogProps } from "./MoveDialog.tsx";

/** The move dialog on its own (M2 PR 11c); Workspace.move.test.tsx runs it in the workspace on synced rows. */
afterEach(cleanup);

const pg = (id: string, title: string, parentId: string | null = null, sortKey = id): Page => ({ id, parentId, title, icon: null, sortKey, trashedAt: null });
const PAGES = [pg("p_a", "Alpha"), pg("p_kid", "Kid", "p_a"), pg("p_b", "Beta"), pg("p_bkid", "Beta kid", "p_b")];
const MINE = [pg("p_m", "Mine")];

function setup(over: Partial<MoveDialogProps> = {}) {
  const calls: string[] = [];
  const props: MoveDialogProps = {
    page: PAGES[0]!,
    section: "workspace",
    pages: PAGES,
    privatePages: MINE,
    below: new Set(["p_a", "p_kid"]),
    notPrivate: null,
    shares: 0,
    onMove: (parentId, section) => calls.push(`move ${parentId} ${section}`),
    onClose: () => calls.push("close"),
    ...over,
  };
  const view = render(<MoveDialog {...props} />);
  return { calls, rerender: (more: Partial<MoveDialogProps>) => view.rerender(<MoveDialog {...props} {...more} />) };
}
const select = () => screen.getByLabelText("Move to") as HTMLSelectElement;
const choices = () => [...select().options].map((o) => `${o.parentElement?.getAttribute("label")}|${o.textContent!.replaceAll(" ", "·")}${o.disabled ? " [x]" : ""}`);
const choose = (value: string) => fireEvent.change(select(), { target: { value } });
const moveButton = () => screen.getByRole("button", { name: /move$/i });

describe("positive", () => {
  it("offers the top of each section and every page there but the page and the pages under it, with where it is now closed", () => {
    setup();
    expect(screen.getByRole("dialog", { name: "Move “Alpha”" })).toBeTruthy();
    expect(choices()).toEqual(["Workspace|Top of the workspace (here now) [x]", "Workspace|···Beta", "Workspace|······Beta kid", "Private|Top of Private", "Private|···Mine"]);
    // The first open place is chosen to start with.
    expect(select().value).toBe("workspace:p_b");
  });

  it("moves to the place chosen: inside a page, to the top of Private, or inside a Private page", () => {
    const { calls } = setup();
    choose("workspace:p_bkid");
    fireEvent.click(moveButton());
    choose("private:");
    fireEvent.click(moveButton());
    choose("private:p_m");
    fireEvent.click(moveButton());
    expect(calls).toEqual(["move p_bkid workspace", "move null private", "move p_m private"]);
  });

  it("says who sees the page in each section, and that the pages inside move with it", () => {
    setup();
    expect(screen.getByText("The pages inside it move with it.")).toBeTruthy();
    choose("private:");
    expect(screen.getByText("In Private, only you will see it. Owners and admins won't either.")).toBeTruthy();
    cleanup();
    setup({ page: MINE[0]!, section: "private", below: new Set(["p_m"]) });
    expect(screen.getByText("In the workspace, everyone in it except guests will see it.")).toBeTruthy();
  });

  it("warns that a move into Private stops sharing, and says so on the button", () => {
    const { calls } = setup({ shares: 3 });
    expect(moveButton().textContent).toBe("Move");
    choose("private:p_m");
    expect(screen.getByRole("note").textContent).toBe("It's shared with guests 3 times, here or on pages inside it. Moving it into Private stops sharing it.");
    fireEvent.click(screen.getByRole("button", { name: "Stop sharing and move" }));
    expect(calls).toEqual(["move p_m private"]);
  });

  it("closes with Cancel and with Escape", () => {
    const { calls } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "a" });
    expect(calls).toEqual(["close", "close"]);
  });
});

describe("negative", () => {
  it("closes Private, saying why, for a workspace page the reader may not take there", () => {
    setup({ notPrivate: "only pages you made can go there." });
    expect(choices().filter((c) => c.startsWith("Private"))).toEqual(["Private|Top of Private [x]", "Private|···Mine [x]"]);
    expect(screen.getByText("It can't go into Private: only pages you made can go there.")).toBeTruthy();
  });

  it("keeps Private open for a Private page whatever the reason given, and offers no move where there is nowhere to go", () => {
    setup({ page: MINE[0]!, section: "private", privatePages: [...MINE, pg("p_m2", "Mine too")], below: new Set(["p_m"]), notPrivate: "not yours" });
    expect(choices()).toContain("Private|Top of Private (here now) [x]");
    expect(choices()).toContain("Private|···Mine too");
    expect(screen.queryByText(/can't go into Private/)).toBeNull();
    cleanup();
    const { calls } = setup({ pages: [PAGES[0]!, PAGES[1]!], privatePages: [], notPrivate: "no" });
    expect(screen.getByText("There's nowhere else for this page to go.")).toBeTruthy();
    expect(screen.queryByLabelText("Move to")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Move$/ })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("doesn't warn about shares moving within the workspace, or out of Private", () => {
    setup({ shares: 2 });
    choose("workspace:p_b");
    expect(screen.queryByRole("note")).toBeNull();
    cleanup();
    setup({ page: MINE[0]!, section: "private", privatePages: [...MINE, pg("p_m2", "Mine too")], below: new Set(["p_m"]), shares: 2 });
    choose("private:p_m2");
    expect(select().value).toBe("private:p_m2");
    expect(screen.queryByRole("note")).toBeNull();
    expect(moveButton().textContent).toBe("Move");
  });
});

describe("edge cases", () => {
  it("marks a subpage's own parent as where it is now, and names an untitled page as the sidebar does", () => {
    setup({ page: PAGES[1]!, below: new Set(["p_kid"]), pages: [...PAGES, pg("p_u", "  ")] });
    expect(choices()).toContain("Workspace|···Alpha (here now) [x]");
    expect(choices()).toContain("Workspace|Top of the workspace");
    expect(choices()).toContain("Workspace|···Untitled");
    cleanup();
    setup({ page: pg("p_u", " ") , below: new Set(["p_u"]) });
    expect(screen.getByRole("dialog", { name: "Move “Untitled”" })).toBeTruthy();
  });

  it("falls back to the first open place when the chosen one goes away, and words one share as once", () => {
    const { calls, rerender } = setup({ shares: 1 });
    choose("private:p_m");
    expect(screen.getByRole("note").textContent).toContain("shared with guests once");
    rerender({ privatePages: [] });
    expect(select().value).toBe("workspace:p_b");
    fireEvent.click(moveButton());
    expect(calls).toEqual(["move p_b workspace"]);
  });

  it("keeps a page id with a colon whole, and orders pages as the sidebar does", () => {
    const { calls } = setup({ pages: [...PAGES, pg("p:z", "Zed", null, "a"), pg("p:y", "Yan", "p:z")] });
    expect(choices().slice(0, 4)).toEqual(["Workspace|Top of the workspace (here now) [x]", "Workspace|···Zed", "Workspace|······Yan", "Workspace|···Beta"]);
    choose("workspace:p:y");
    fireEvent.click(moveButton());
    expect(calls).toEqual(["move p:y workspace"]);
  });
});

/** A guest's move (M2 PR 11d): only inside pages they can edit; no top level, no Private. */
describe("positive, guests", () => {
  it("offers a guest only the pages they can edit, showing the others closed as view only, with no top and no Private", () => {
    const { calls } = setup({ page: PAGES[1]!, below: new Set(["p_kid"]), privatePages: [], editable: new Set(["p_a", "p_kid", "p_bkid"]) });
    expect(choices()).toEqual(["Workspace|Alpha (here now) [x]", "Workspace|Beta (view only) [x]", "Workspace|···Beta kid"]);
    expect(select().value).toBe("workspace:p_bkid");
    fireEvent.click(moveButton());
    expect(calls).toEqual(["move p_bkid workspace"]);
    expect(screen.queryByText(/Private/)).toBeNull();
    // No empty Private group either.
    expect([...select().querySelectorAll("optgroup")].map((g) => g.getAttribute("label"))).toEqual(["Workspace"]);
  });
});

describe("negative, guests", () => {
  it("has nowhere for a guest's page to go when every other page is view only or under it", () => {
    setup({ page: PAGES[1]!, below: new Set(["p_kid"]), privatePages: [], editable: new Set(["p_kid"]) });
    expect(screen.getByText("There's nowhere else for this page to go.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /move$/i })).toBeNull();
  });
});

describe("edge cases, guests", () => {
  it("shows a guest's pages from the top of what they see, and an empty list of editable pages as nowhere", () => {
    setup({ page: PAGES[0]!, below: new Set(["p_a", "p_kid"]), privatePages: MINE, editable: new Set() });
    expect(screen.getByText("There's nowhere else for this page to go.")).toBeTruthy();
    cleanup();
    setup({ page: PAGES[0]!, below: new Set(["p_a", "p_kid"]), privatePages: MINE, editable: new Set(["p_b"]) });
    expect(choices()).toEqual(["Workspace|Beta", "Workspace|···Beta kid (view only) [x]"]);
  });
});

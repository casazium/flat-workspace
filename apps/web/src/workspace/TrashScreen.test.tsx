// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TrashedPage } from "../rows/queries.ts";
import type { DeletingApi } from "./DeleteForGood.tsx";
import type { TrashLine } from "./trashLines.ts";
import { TrashScreen, type TrashScreenProps } from "./TrashScreen.tsx";

const NONE = { pages: 0, tables: 0, rows: 0 };
const line = (id: string, more: Partial<TrashedPage> = {}, rest: Partial<Omit<TrashLine, "page">> = {}): TrashLine => ({
  page: { id, parentId: null, title: id, icon: null, sortKey: "a0", trashedAt: "2026-12-20T12:00:00.000Z", private: false, inside: NONE, ...more },
  where: null,
  ...rest,
});
const EFFECTS = { pages: 0, tables: 0, rows: 0, files: 0, breaks: [], moreBreaks: 0 };
function setup(lines: TrashScreenProps["lines"], over: Partial<TrashScreenProps> = {}) {
  const restore = vi.fn(async () => true);
  const openPage = vi.fn();
  const onDeleted = vi.fn();
  const deleting: DeletingApi = {
    unsent: async () => 0,
    onChange: () => () => {},
    refused: async () => 0,
    look: vi.fn(async () => ({ ...EFFECTS, mark: "m" })),
    lookAll: vi.fn(async () => ({ ...EFFECTS, pages: 2, recent: 0, lines: [{ id: "A", title: "A", mark: "ma" }, { id: "B", title: "B", mark: "mb" }] })),
    remove: vi.fn(async () => ({ deleted: 1 })),
  };
  const props = { lines, canRestore: () => true, restore, canDelete: () => false, deleting, onDeleted, openPage, hrefOf: (id: string) => `/p/${id}`, ...over };
  const view = render(<TrashScreen {...props} />);
  return { restore, openPage, onDeleted, deleting, show: (next: TrashScreenProps["lines"]) => view.rerender(<TrashScreen {...props} lines={next} />) };
}
const button = (name: string) => screen.getByRole("button", { name: `Restore ${name}` });
const press = async (name: string) => {
  button(name).focus();
  await act(async () => void fireEvent.click(button(name)));
};
afterEach(cleanup);

describe("positive", () => {
  it("lists each page with where it was, what is inside and when it went, and the reader's Private ones apart", () => {
    setup([line("Mine", { private: true, inside: { ...NONE, pages: 1 } }), line("Plan", { inside: { pages: 3, tables: 1, rows: 40 } }, { where: "Home" }), line("Notes"), line("Tasks", { kind: "database", inside: { ...NONE, rows: 2 } })]);
    const mine = within(screen.getByRole("list", { name: "Private pages in the trash" })).getAllByRole("listitem");
    expect(mine.map((li) => li.querySelector("strong")!.textContent)).toEqual(["Mine"]);
    expect(mine[0]!.textContent).toContain("With 1 page inside");
    expect(screen.getByRole("heading", { name: "Private" })).toBeTruthy();
    const [plan, notes, tasks, ...none] = within(screen.getByRole("list", { name: "Pages in the trash" })).getAllByRole("listitem");
    const went = new Date("2026-12-20T12:00:00.000Z").toLocaleDateString(undefined, { dateStyle: "medium" });
    expect([...plan!.querySelectorAll(".facts span")].map((s) => s.textContent)).toEqual(["In Home", "With 3 pages, 1 database and 40 rows inside", `Moved here ${went}`]);
    expect(notes!.textContent).not.toContain("inside");
    expect(tasks!.textContent).toContain("With 2 rows inside");
    expect(none).toEqual([]);
  });

  it("deletes a page for good once asked, says so, drops its line and moves the keyboard to the next page's Restore", async () => {
    const s = setup([line("A"), line("B")], { canDelete: () => true });
    const del = screen.getByRole("button", { name: "Delete for good A" });
    del.focus();
    await act(async () => void fireEvent.click(del));
    const ask = screen.getByRole("alertdialog", { name: "Delete “A” for good?" });
    expect(document.activeElement).toBe(within(ask).getByRole("button", { name: "Cancel" }));
    await act(async () => void fireEvent.click(within(ask).getByRole("button", { name: "Delete for good" })));
    expect(s.deleting.remove).toHaveBeenCalledWith("A", "m");
    expect(s.onDeleted).toHaveBeenCalledWith(["A"]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("“A” was deleted for good.");
    s.show([line("B")]);
    expect(document.activeElement).toBe(button("B"));
  });

  it("empties each trash apart, says how many went, and puts the keyboard on the heading", async () => {
    const s = setup([line("A"), line("B"), line("Mine", { private: true })], { canDelete: () => true });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Empty trash…" })));
    expect(s.deleting.lookAll).toHaveBeenLastCalledWith("workspace");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "empty" } });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Empty trash" })));
    expect(s.onDeleted.mock.calls).toEqual([[["A"]], [["B"]]]);
    expect(screen.getByRole("status").textContent).toBe("2 items were deleted for good.");
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Trash" }));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Empty Private trash…" })));
    expect(s.deleting.lookAll).toHaveBeenLastCalledWith("private");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("restores a page, says so, and opens it from there", async () => {
    const s = setup([line("Plan")]);
    await press("Plan");
    expect(s.restore).toHaveBeenCalledWith("Plan");
    s.show([]);
    expect(screen.getByRole("status").textContent).toBe("“Plan” is back. Open it");
    const link = screen.getByRole("link", { name: "Open it" });
    expect(link.getAttribute("href")).toBe("/p/Plan");
    fireEvent.click(link);
    expect(s.openPage).toHaveBeenCalledWith("Plan");
  });

  it("moves the keyboard to the next page's Restore", async () => {
    const s = setup([line("A"), line("B"), line("C")]);
    await press("A");
    s.show([line("B"), line("C")]);
    expect(document.activeElement).toBe(button("B"));
  });
});

describe("negative", () => {
  it("offers a member no deletion but of their own Private pages", () => {
    setup([line("Plan"), line("Mine", { private: true })], { canDelete: (page) => page.private });
    expect(screen.getAllByRole("button", { name: /^(Delete|Empty)/ }).map((b) => b.textContent)).toEqual(["Delete for good", "Empty Private trash…"]);
    expect(screen.getByRole("button", { name: "Delete for good Mine" })).toBeTruthy();
  });

  it("can't delete while offline, and says why; Restore still can", () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      setup([line("Plan"), line("Mine", { private: true })], { canDelete: () => true });
      expect(screen.getAllByRole("button", { name: /^(Delete|Empty)/ }).map((b) => (b as HTMLButtonElement).disabled)).toEqual([true, true, true, true]);
      expect(screen.getByText("You're offline. Deleting for good needs a connection.")).toBeTruthy();
      expect((button("Plan") as HTMLButtonElement).disabled).toBe(false);
    } finally {
      online.mockRestore();
    }
  });

  it("deletes nothing when the question is closed, and gives the keyboard back", async () => {
    const s = setup([line("Plan")], { canDelete: () => true });
    const del = screen.getByRole("button", { name: "Delete for good Plan" });
    del.focus();
    await act(async () => void fireEvent.click(del));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.activeElement).toBe(del);
    expect(s.deleting.remove).not.toHaveBeenCalled();
    expect(s.onDeleted).not.toHaveBeenCalled();
  });

  it("asks of each trash and each page anew, and takes no press on what is behind", async () => {
    const onAsking = vi.fn();
    const s = setup([line("A"), line("B"), line("Mine", { private: true })], { canDelete: () => true, onAsking });
    vi.mocked(s.deleting.lookAll).mockImplementation(async (all) => ({ ...EFFECTS, pages: 1, recent: 0, lines: [{ id: all, title: all, mark: all }] }));
    vi.mocked(s.deleting.look).mockImplementation(async (id) => ({ ...EFFECTS, mark: id }));
    const click = (name: string) => act(async () => void fireEvent.click(screen.getByRole("button", { name })));
    const [workspace, mine, a, b] = ["Empty trash…", "Empty Private trash…", "Delete for good A", "Delete for good B"].map((name) => screen.getByRole("button", { name }));
    await act(async () => void fireEvent.click(workspace!));
    expect(onAsking.mock.calls).toEqual([[true]]);
    for (const behind of [workspace, mine, a, b]) expect(behind!.closest("[inert]")).not.toBeNull();
    expect(screen.getByRole("alertdialog").closest("[inert]")).toBeNull();
    // However it's reached, the other trash is counted for itself: not the team's pages under the Private title.
    await act(async () => void fireEvent.click(mine!));
    expect(screen.getByRole("heading", { name: "Empty your Private trash?" })).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "empty" } });
    await click("Empty trash");
    expect(vi.mocked(s.deleting.remove).mock.calls).toEqual([["private", "private"]]);
    expect(onAsking.mock.calls).toEqual([[true], [false]]);
    await act(async () => void fireEvent.click(a!));
    await act(async () => void fireEvent.click(b!));
    await click("Delete for good");
    expect(vi.mocked(s.deleting.remove).mock.calls.at(-1)).toEqual(["B", "B"]);
  });

  it("says when what it was to delete wasn't there", async () => {
    const s = setup([line("A"), line("B")], { canDelete: () => true });
    vi.mocked(s.deleting.remove).mockResolvedValue({ deleted: 0 });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Delete for good A" })));
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Delete for good" })));
    expect(screen.getByRole("status").textContent).toBe("“A” had already gone, or you can no longer open it.");
    expect(s.onDeleted).toHaveBeenCalledWith(["A"]);
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Empty trash…" })));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "empty" } });
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: "Empty trash" })));
    expect(screen.getByRole("status").textContent).toBe("Nothing was deleted. 2 had already gone, or you can no longer open them.");
  });

  it("gives the keyboard to the heading when the line that asked has gone meanwhile", async () => {
    const s = setup([line("A"), line("B")], { canDelete: () => true });
    const del = screen.getByRole("button", { name: "Delete for good A" });
    del.focus();
    await act(async () => void fireEvent.click(del));
    s.show([line("B")]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Trash" }));
  });

  it("offers no Restore on a page the reader can't change", () => {
    setup([line("Plan")], { canRestore: () => false });
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("View only")).toBeTruthy();
  });

  it("says nothing is back when restoring failed", async () => {
    setup([line("Plan")], { restore: async () => false });
    await press("Plan");
    expect(screen.getByRole("status").textContent).toBe("");
    expect(document.activeElement).toBe(button("Plan"));
  });

  it("asks once for two quick presses", async () => {
    let done: (ok: boolean) => void = () => {};
    const restore = vi.fn(() => new Promise<boolean>((r) => (done = r)));
    setup([line("Plan")], { restore });
    fireEvent.click(button("Plan"));
    fireEvent.click(button("Plan"));
    expect(restore).toHaveBeenCalledTimes(1);
    await act(async () => done(true));
    // And again later, if it went to the trash again.
    fireEvent.click(button("Plan"));
    expect(restore).toHaveBeenCalledTimes(2);
  });
});

describe("edge cases", () => {
  it("stops saying a page is back once it's in the trash again, as when the server refuses", async () => {
    const s = setup([line("Plan")]);
    await press("Plan");
    // Still listed while the device's rows are read again: that isn't a refusal.
    expect(screen.getByRole("status").textContent).toBe("“Plan” is back. Open it");
    s.show([]);
    s.show([line("Plan")]);
    expect(screen.getByRole("status").textContent).toBe("“Plan” is in the trash again. If it couldn't be restored, the page list says why.");
    expect(screen.queryByRole("link", { name: "Open it" })).toBeNull();
    await press("Plan");
    expect(screen.getByRole("status").textContent).toBe("“Plan” is back. Open it");
  });

  it("tells loading from empty", () => {
    const s = setup(null);
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("The trash is empty.")).toBeNull();
    s.show([]);
    expect(screen.getByText("The trash is empty.")).toBeTruthy();
  });

  it("gives the keyboard to the heading after the last one, and skips a page that has no Restore", async () => {
    const s = setup([line("A"), line("B"), line("C")], { canRestore: (p) => p.id !== "B" });
    await press("A");
    s.show([line("B"), line("C")]);
    expect(document.activeElement).toBe(button("C"));
    await press("C");
    s.show([line("B")]);
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Trash" }));
  });

  it("leaves the keyboard where the reader took it", async () => {
    const s = setup([line("A"), line("B"), line("C")]);
    await press("A");
    button("C").focus();
    s.show([line("B"), line("C")]);
    expect(document.activeElement).toBe(button("C"));
  });

  it("shows a page without a title or a date, and a database's icon", () => {
    setup([line("x", { title: " ", trashedAt: null, kind: "database" }), line("y", { trashedAt: "nonsense", icon: "🌱" })]);
    const [a, b] = screen.getAllByRole("listitem");
    expect(a!.textContent).toBe("UntitledRestore");
    expect(a!.querySelector("[data-icon-name]")!.getAttribute("data-icon-name")).toBe("table");
    expect(b!.textContent).toBe("🌱yRestore");
  });

  it("leaves a new tab to the browser", async () => {
    const s = setup([line("Plan")]);
    await press("Plan");
    const link = screen.getByRole("link", { name: "Open it" });
    link.addEventListener("click", (e) => e.preventDefault());
    fireEvent.click(link, { metaKey: true });
    expect(s.openPage).not.toHaveBeenCalled();
  });
});
